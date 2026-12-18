// The browser binding's wait and session callbacks share one Settings writer. Intercept callback registration while
// retaining the real binding, the real callbacks and the database writes. A gate pauses only the Settings operation.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { readWaitEnded, waitEndedKey } from "../dist/browser-wait-ended.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const TOOLS_URL = new URL("../dist/tools.js", import.meta.url).href;
const ROW = { at: new Date(T0).toISOString(), why: "The browser was released while the run waited for you." };
const LATER = { at: new Date(T0 + 1).toISOString(), why: "The later browser wait ended." };
const SESSION = {
  session: { tag: "browser-1", resourceId: "browser-1" },
  liveView: { fullscreen: "http://127.0.0.1:47000/v/" + "v".repeat(22) + "#t=" + "t".repeat(43) },
};

const wrappers = new Map([
  ["./browser-person.js", { factory: "personHands", callback: "waitEnded" }],
  ["@parcha/pi-browser/durable", { factory: "createBrowserExtension", callback: "onSession" }],
]);

const dataModule = (source) => "data:text/javascript," + encodeURIComponent(source);
const registry = dataModule("export const captured = {}");
const { captured } = await import(registry);

function recordCallbacks() {
  return registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      const wrap = context.parentURL === TOOLS_URL && wrappers.get(specifier);
      if (!wrap) return resolved;
      const { factory, callback } = wrap;
      return {
        shortCircuit: true,
        url: dataModule([
          'import { captured } from ' + JSON.stringify(registry),
          'import { ' + factory + ' as real } from ' + JSON.stringify(resolved.url),
          'export * from ' + JSON.stringify(resolved.url),
          'export function ' + factory + '(options) {',
          '  captured.' + callback + ' = options.' + callback,
          '  return real(options)',
          '}',
        ].join("\n")),
      };
    },
  });
}

function gate(t) {
  const entered = Promise.withResolvers();
  const leaving = Promise.withResolvers();
  t.after(leaving.resolve);
  return {
    entered: entered.promise,
    release: leaving.resolve,
    async hold() {
      entered.resolve();
      await leaving.promise;
    },
  };
}

async function bindBrowser(t, store, dir, runId, { beforePut, beforeRemove } = {}) {
  await queued(store, runId);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  assert.ok(claim);
  const key = waitEndedKey(runId);
  const trace = [];
  const markDone = Promise.withResolvers();
  const settings = {
    get: store.settings.get,
    async browserWaitText(id) {
      assert.equal(id, runId);
      trace.push("wait read");
      return store.settings.browserWaitText(id);
    },
    async moveBrowserWait(id, event) {
      assert.equal(id, runId);
      if (event.kind === "mark") {
        trace.push("mark entered");
        try {
          await beforePut?.();
          const wrote = await store.settings.moveBrowserWait(id, event);
          trace.push("mark stored");
          return wrote;
        } catch (error) {
          trace.push("mark rejected");
          throw error;
        } finally {
          markDone.resolve();
        }
      }
      trace.push("clear entered");
      await beforeRemove?.();
      const cleared = await store.settings.moveBrowserWait(id, event);
      trace.push("clear removed");
      return cleared;
    },
  };

  const hook = recordCallbacks();
  try {
    const { TOOLS } = await import(TOOLS_URL);
    await TOOLS.browser.bind({
      where: { ref: { id: runId }, root: dir, work: dir },
      env: {},
      browserComputer: { provider: "browserbase", features: {} },
      store: { ...store, settings },
      claim,
      redact: (text) => text,
      install() {},
      onConversation() {},
      beforeResume() {},
      beforeRelease() {},
      liveViewers: {
        async put({ tag, id }) {
          assert.equal(tag, SESSION.session.tag);
          assert.equal(id, "v".repeat(22));
          trace.push("viewer published");
          return true;
        },
        async drop() { assert.fail("the fixture did not release a session"); },
      },
    });
  } finally {
    hook.deregister();
  }
  const { waitEnded, onSession } = captured;
  assert.equal(typeof waitEnded, "function");
  assert.equal(typeof onSession, "function");
  return {
    trace, claim, key, marked: markDone.promise,
    mark: (row = ROW) => waitEnded(Date.parse(row.at), row.why),
    launch: (change = "launched") => onSession(SESSION, change),
    read: () => readWaitEnded(store.settings, runId),
    stored: () => store.settings.get(key),
    seed: (row = ROW) => store.settings.put(key, { ...row, epoch: claim.epoch }),
  };
}

test("a delayed wait mark cannot reappear after the launch that clears it", { timeout: 15_000 }, async (t) => {
  const write = gate(t);
  const { store, dir } = await storeOn(t);
  const browser = await bindBrowser(t, store, dir, "wait-first", { beforePut: write.hold });

  browser.mark();
  await write.entered;
  assert.equal(await browser.stored(), undefined, "the wait mark has reached Settings and has not written");
  const launching = browser.launch();
  try {
    // The launch has only the record callback's resolved promise before its clear. Check entry rather than
    // guessing how long the database needs. Main can finish the clear while the write is still gated.
    await setImmediate();
    if (browser.trace.includes("clear entered")) await launching;
  } finally {
    write.release();
  }
  await Promise.all([browser.marked, launching]);
  assert.equal(await browser.stored(), undefined, "the launched session cannot leave the old wait on Screen");
  assert.deepEqual(browser.trace, [
    "wait read", "mark entered", "mark stored", "clear entered", "clear removed", "viewer published",
  ]);
});

test("a wait that ends during the preceding launch clear survives that launch", { timeout: 15_000 }, async (t) => {
  const clear = gate(t);
  const { store, dir } = await storeOn(t);
  const browser = await bindBrowser(t, store, dir, "launch-first", { beforeRemove: clear.hold });
  await browser.seed();

  const launching = browser.launch();
  await clear.entered;
  try {
    browser.mark(LATER);
    await setImmediate();
    if (browser.trace.includes("mark entered")) await browser.marked;
  } finally {
    clear.release();
  }
  await Promise.all([launching, browser.marked]);
  assert.deepEqual(await browser.stored(), { ...LATER, epoch: browser.claim.epoch }, "the preceding clear cannot erase the later wait");
  assert.deepEqual(await browser.read(), LATER, "Screen still reads only the wait's time and words");
  assert.ok(browser.trace.indexOf("clear removed") < browser.trace.indexOf("mark entered"));
  assert.ok(browser.trace.indexOf("clear removed") < browser.trace.indexOf("viewer published"));
});

test("the wait callback enqueues before the next microtask", { timeout: 15_000 }, async (t) => {
  const write = gate(t);
  const { store, dir } = await storeOn(t);
  const browser = await bindBrowser(t, store, dir, "synchronous", { beforePut: write.hold });

  browser.mark();
  queueMicrotask(() => browser.trace.push("next microtask"));
  try {
    await write.entered;
    await setImmediate();
    assert.deepEqual(browser.trace, ["wait read", "next microtask", "mark entered"], "enqueue occurs on the wait callback's own stack");
  } finally {
    write.release();
    await browser.marked;
  }
  assert.deepEqual(await browser.read(), ROW);
});

test("a rejected wait mark leaves the following launch clear usable", { timeout: 15_000 }, async (t) => {
  const write = gate(t);
  const { store, dir } = await storeOn(t);
  const browser = await bindBrowser(t, store, dir, "rejected", {
    beforePut: async () => {
      await write.hold();
      throw new Error("Settings refused the mark");
    },
  });
  await browser.seed();

  browser.mark(LATER);
  await write.entered;
  const launching = browser.launch();
  try {
    await setImmediate();
    if (browser.trace.includes("clear entered")) await launching;
  } finally {
    write.release();
  }
  await Promise.all([browser.marked, launching]);
  assert.equal(await browser.stored(), undefined, "a rejected mark cannot wedge the queued clear");
  assert.deepEqual(browser.trace, [
    "wait read", "mark entered", "mark rejected", "clear entered", "clear removed", "clear entered", "clear removed", "viewer published",
  ]);
});

test("a gated wait in one browser binding does not delay another binding's launch", { timeout: 15_000 }, async (t) => {
  const write = gate(t);
  const { store, dir } = await storeOn(t);
  const first = await bindBrowser(t, store, dir, "first", { beforePut: write.hold });
  const second = await bindBrowser(t, store, dir, "second");
  await second.seed();

  first.mark();
  await write.entered;
  try {
    await second.launch();
    assert.equal(await first.stored(), undefined);
    assert.equal(await second.stored(), undefined);
    assert.deepEqual(second.trace, ["wait read", "clear entered", "clear removed", "viewer published"]);
  } finally {
    write.release();
    await first.marked;
  }
  assert.deepEqual(await first.read(), ROW);
});

test("a session notification without a launch leaves the ended wait in place", { timeout: 15_000 }, async (t) => {
  const { store, dir } = await storeOn(t);
  const browser = await bindBrowser(t, store, dir, "keep-wait");
  await browser.seed();
  const before = await browser.stored();

  await browser.launch("kept");
  assert.deepEqual(await browser.stored(), before);
  assert.deepEqual(await browser.read(), ROW);
  assert.deepEqual(browser.trace, ["viewer published"]);
});

test("launch clears a legacy wait but leaves the current claim's replacement", { timeout: 15_000 }, async (t) => {
  const { store, dir } = await storeOn(t);
  const browser = await bindBrowser(t, store, dir, "epoch");
  await store.settings.put(browser.key, ROW);
  await browser.launch();
  assert.equal(await browser.stored(), undefined, "a legacy row is still cleared");

  const later = { ...LATER, epoch: browser.claim.epoch + 1 };
  await store.settings.put(browser.key, later);
  await browser.launch();
  assert.deepEqual(await browser.stored(), later, "the existing clear guard still protects a later epoch");
  assert.deepEqual(await browser.read(), LATER);
  assert.deepEqual(browser.trace, [
    "wait read", "clear entered", "clear removed", "viewer published",
    "wait read", "viewer published",
  ]);
});
