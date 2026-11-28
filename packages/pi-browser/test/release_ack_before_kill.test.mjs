import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { FakeBackend, fakeDriver } from "@parcha/pi-browser/testing";
import { DRIVER_ACK_BEFORE_KILL_MS } from "../dist/core/custody.js";
import { AGENT, browsesOnce, init, open, PAGE, START, until } from "./fixtures/storage-failure.mjs";

// A release that ends the session closes its drivers first and lets them answer before the session is ended, for
// DRIVER_ACK_BEFORE_KILL_MS at most: a driver whose close never comes back holds the end of the session that long, not
// for its whole close bound (DRIVER_CLOSE_MS, 25 s).

/** `storage` that tells when a commit first creates the browser's release task: that is when the session's end starts. */
function watched(storage) {
  let created;
  const taskCreated = new Promise((resolve) => { created = resolve; });
  const commit = async (batches, receive, context) => {
    if (batches.flat().some((write) => write.type === "task" && write.value?.kind === "browser.release")) created(Date.now());
    return storage.commit(batches, receive, context);
  };
  return { taskCreated, storage: new Proxy(storage, { get: (target, key) => key === "commit" ? commit : typeof target[key] === "function" ? target[key].bind(target) : target[key] }) };
}

test("a close release whose driver never answers its close starts ending the session at the ack bound, not at the driver's close bound", async (t) => {
  const backend = new FakeBackend({ start: START, pages: { [START]: PAGE } });
  // The driver's close comes back only when the test ends: until then it never answers.
  let answer = () => {};
  const answered = new Promise((resolve) => { answer = resolve; });
  const driver = async (...args) => {
    const d = await fakeDriver(backend)(...args);
    return { ...d, close: async () => { await answered; await d.close(); } };
  };
  const { taskCreated, storage } = watched(new MemoryStorage());
  const { harness, browser } = await open(storage, { provider: backend.provider, driver, responses: browsesOnce() });
  t.after(async () => { answer(); await harness.close(ctx).catch(() => undefined); await browser.close(); });
  const root = await harness.root(ctx, { agent: AGENT, init: init(browser) });
  await (await root.submit({ type: "input", content: "Look at the shop." }, ctx)).wait(ctx);
  assert.equal(backend.liveCount(), 1, "the conversation holds a live session");

  const started = Date.now();
  const releasing = browser.release(root, "close", ctx);
  // Gated on the release task's creation; the ceiling only turns a release task that never comes into a failure.
  const at = await Promise.race([taskCreated, new Promise((resolve) => setTimeout(() => resolve(null), DRIVER_ACK_BEFORE_KILL_MS + 10_000).unref())]);
  assert.ok(at !== null, `the release task was created within ${DRIVER_ACK_BEFORE_KILL_MS + 10_000} ms of the release`);
  const waited = at - started;
  assert.ok(waited >= DRIVER_ACK_BEFORE_KILL_MS - 50, `the release let the driver's close run for its ack bound first (${waited} ms of ${DRIVER_ACK_BEFORE_KILL_MS})`);
  assert.ok(waited < DRIVER_ACK_BEFORE_KILL_MS + 1_000, `and started ending the session at that bound (${waited} ms of ${DRIVER_ACK_BEFORE_KILL_MS})`);

  answer();
  await releasing;
  assert.equal(await until(() => backend.liveCount() === 0), true, "the release task released the session");
});

test("a close release whose driver answers its close at once starts ending the session after the answer, with no wait for the bound", async (t) => {
  const backend = new FakeBackend({ start: START, pages: { [START]: PAGE } });
  let closedAt = null;
  const driver = async (...args) => {
    const d = await fakeDriver(backend)(...args);
    return { ...d, close: async () => { await d.close(); closedAt = Date.now(); } };
  };
  const { taskCreated, storage } = watched(new MemoryStorage());
  const { harness, browser } = await open(storage, { provider: backend.provider, driver, responses: browsesOnce() });
  t.after(async () => { await harness.close(ctx).catch(() => undefined); await browser.close(); });
  const root = await harness.root(ctx, { agent: AGENT, init: init(browser) });
  await (await root.submit({ type: "input", content: "Look at the shop." }, ctx)).wait(ctx);

  const started = Date.now();
  await browser.release(root, "close", ctx);
  const at = await taskCreated;
  assert.ok(closedAt !== null && closedAt <= at, `the driver's close came back before the release task was created (closed ${closedAt}, task ${at})`);
  assert.ok(at - started < DRIVER_ACK_BEFORE_KILL_MS, `with no wait for the bound (${at - started} ms)`);
  assert.equal(await until(() => backend.liveCount() === 0), true, "the release task released the session");
});
