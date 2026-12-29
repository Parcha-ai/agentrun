import assert from "node:assert/strict";
import { test } from "node:test";
import * as cap from "../dist/kernel/cap/index.js";

test("ending without reports sets no timer and seals the intake immediately", async t => {
  const timers = t.mock.method(globalThis, "setTimeout");
  const reports = new cap.EndReports(new AbortController().signal);
  const done = reports.finish();
  assert.equal(await reports.collect(async () => assert.fail("late report")), undefined);
  await done;
  assert.equal(timers.mock.callCount(), 0);
});

test("two prices share one end deadline, including a report still opening its session", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reports = new cap.EndReports(new AbortController().signal);
  const first = Promise.withResolvers(), second = Promise.withResolvers();
  const a = reports.collect(() => first.promise);
  const b = reports.collect(() => second.promise);
  const done = reports.finish();
  assert.equal(reports.finish(), done);
  t.mock.timers.tick(9_999);
  first.resolve(1.5);
  assert.equal(await a, 1.5);
  assert.equal(reports.signal.aborted, false);
  t.mock.timers.tick(1);
  await done;
  assert.equal(reports.signal.aborted, true);
  second.resolve(undefined);
  await b;
});

test("loss of ownership ends the wait without accepting another price", async () => {
  const owner = new AbortController();
  const reports = new cap.EndReports(owner.signal);
  const price = Promise.withResolvers();
  const accepted = reports.collect(() => price.promise);
  const done = reports.finish();
  owner.abort();
  await done;
  assert.equal(reports.signal.aborted, true);
  assert.equal(await reports.collect(async () => assert.fail("lost ownership")), undefined);
  price.resolve(undefined);
  await accepted;
});
