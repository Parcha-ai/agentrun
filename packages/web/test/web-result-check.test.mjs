import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { searchText, webFetchText } from "../dist/index.js";
import { deciderFrom } from "../dist/server.js";
import { pagesOf, scoringProvider } from "./fixtures/decide-runs.mjs";
import { fakeWeb, PUBLIC } from "./fixtures/web-runs.mjs";

const text = "PAGE-A";
const page = { url: PUBLIC, text, form: "text" };
const wall = { type: "choice", choice: "content", probabilities: { content: 1 } };
const decider = () => deciderFrom(scoringProvider({ wall, injection: 0 }).provider, { price: { requestUsd: 0.0002 } });

function watchRejections(t) {
  const errors = [];
  const caught = error => errors.push(error);
  process.on("unhandledRejection", caught);
  t.after(async () => {
    await tick();
    process.off("unhandledRejection", caught);
    assert.deepEqual(errors, []);
  });
}

async function read(web, tool) {
  if (tool === "web_search") return searchText((await web.search({ objective: "Notes" })).answer);
  if (tool === "web_fetch") {
    const { answer, receipt } = await web.fetch(PUBLIC);
    if (answer.withheld) {
      assert.equal(receipt.unsifted, undefined);
      assert.doesNotMatch(JSON.stringify(answer), /PAGE-A|CHECK-A/);
    }
    return { message: webFetchText(answer), retryable: answer.retryable };
  }
  const reply = await web.guardRead(page);
  return { message: reply.withheld ?? reply.show(text), retryable: reply.retryable };
}

for (const tool of ["web_fetch", "browser_read"]) for (const ms of [50, undefined]) {
  test(`${tool} holds a stalled gate check at the ${ms ?? "default"} bound and allows a retry`, async t => {
    watchRejections(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const started = Promise.withResolvers(), events = [];
    let calls = 0;
    const web = fakeWeb({
      judge: { decider: decider(), pageGuard: "off", resultGuard: "gate", async checkResult({ signal }) {
        if (++calls === 1) {
          started.resolve(signal);
          return new Promise(() => {});
        }
      } },
      send: { parallel: pagesOf(text) }, bounds: { decideMs: ms },
      log(event, fields) { if (event === "result_guard") events.push(fields); },
    });
    const pending = read(web, tool);
    const signal = await started.promise;
    t.mock.timers.tick((ms ?? 30_000) - 1);
    assert.equal(await Promise.race([pending, tick()]), undefined);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    const refusal = await Promise.race([pending, tick()]);
    assert.equal(refusal?.retryable, true);
    assert.match(refusal.message, new RegExp(`page guard is unavailable.*Retry the read.*${tool}`));
    assert.doesNotMatch(refusal.message, /PAGE-A/);
    assert.equal(signal.aborted, true);
    assert.match((await read(web, tool)).message, /PAGE-A/);
    assert.equal(calls, 2);
    assert.deepEqual(events, [{ mode: "gate", surface: "web", tool, harm: "unjudged", action: "withhold" }]);
  });
}

for (const tool of ["web_fetch", "browser_read", "web_search"]) for (const ms of [50, undefined]) {
  test(`${tool} delivers before a stalled shadow check and aborts at the ${ms ?? "default"} bound`, async t => {
    watchRejections(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const started = Promise.withResolvers(), events = [];
    const make = checkResult => fakeWeb({
      judge: { decider: decider(), pageGuard: "off", resultGuard: "shadow", checkResult },
      ...(tool === "web_search" ? {} : { send: { parallel: pagesOf(text) } }), bounds: { decideMs: ms },
      log(event, fields) { if (event === "result_guard") events.push(fields); },
    });
    const expected = await read(make(), tool);
    const pending = read(make(({ signal }) => {
      started.resolve(signal);
      return new Promise(() => {});
    }), tool);
    const signal = await started.promise;
    assert.deepEqual(await Promise.race([pending, tick()]), expected);
    t.mock.timers.tick((ms ?? 30_000) - 1);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(signal.aborted, true);
    assert.deepEqual(events, [{ mode: "shadow", surface: "web", tool, harm: "unjudged", action: "would_withhold" }]);
  });
}

test("a shared browser gate check gives each reader its full deadline and aborts only after both expire", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const signals = [];
  const web = fakeWeb({
    judge: { decider: decider(), pageGuard: "off", resultGuard: "gate", checkResult({ signal }) {
      signals.push(signal);
      return new Promise(() => {});
    } },
    bounds: { decideMs: 50 },
  });
  const first = read(web, "browser_read");
  await tick();
  t.mock.timers.tick(20);
  const second = read(web, "browser_read");
  await tick();
  assert.equal(signals.length, 1);
  t.mock.timers.tick(30);
  assert.equal((await Promise.race([first, tick()]))?.retryable, true);
  assert.equal(signals[0].aborted, false);
  t.mock.timers.tick(19);
  assert.equal(await Promise.race([second, tick()]), undefined);
  t.mock.timers.tick(1);
  assert.equal((await Promise.race([second, tick()]))?.retryable, true);
  assert.equal(signals[0].aborted, true);
});

test("a late shadow refusal logs once without the text, even when logging rejects", async t => {
  watchRejections(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = Promise.withResolvers(), events = [];
  const web = fakeWeb({
    judge: { decider: decider(), pageGuard: "off", resultGuard: "shadow", checkResult: () => pending.promise },
    log(event, fields) {
      if (event !== "result_guard") return;
      events.push(fields);
      return Promise.reject(new Error("LOG-A"));
    },
  });
  const delivery = await Promise.race([read(web, "browser_read"), tick()]);
  assert.match(delivery?.message ?? "", /PAGE-A/);
  assert.deepEqual(events, []);
  pending.resolve({ withheld: "LINE-A" });
  await tick();
  t.mock.timers.tick(30_000);
  assert.deepEqual(events, [{ mode: "shadow", surface: "web", tool: "browser_read", harm: "refuse", action: "would_withhold" }]);
});

for (const tool of ["web_fetch", "browser_read"]) {
  test(`${tool} defaults to shadow for result moderation even with a page gate`, async () => {
    const web = fakeWeb({
      judge: { decider: decider(), pageGuard: "gate", checkResult: async () => ({ withheld: "LINE-A" }) },
      send: { parallel: pagesOf(text) },
    });
    assert.match((await read(web, tool)).message, /PAGE-A/);
  });

  test(`${tool} leaves a disabled result check idle even with a page gate`, async () => {
    let calls = 0;
    const web = fakeWeb({
      judge: { decider: decider(), pageGuard: "gate", resultGuard: "off", checkResult: async () => { calls++; } },
      send: { parallel: pagesOf(text) },
    });
    assert.match((await read(web, tool)).message, /PAGE-A/);
    assert.equal(calls, 0);
  });

  test(`${tool} never delivers a stopped result check when only result moderation gates`, async () => {
    const stop = new AbortController();
    const web = fakeWeb({
      judge: { decider: decider(), pageGuard: "off", resultGuard: "gate", async checkResult() { queueMicrotask(() => stop.abort()); } },
      send: { parallel: pagesOf(text) },
    });
    const signal = stop.signal;
    if (tool === "web_fetch") {
      const { answer } = await web.fetch(PUBLIC, { signal });
      assert.equal(answer.retryable, true);
      assert.doesNotMatch(webFetchText(answer), /PAGE-A/);
    } else {
      const reply = await web.guardRead(page, signal);
      assert.equal(reply.retryable, true);
      assert.ok(reply.withheld);
    }
  });

  for (const [pageGuard, mode] of [["off", "gate"], ["gate", "shadow"], ["warn", "shadow"]]) {
    test(`${tool} with page ${pageGuard} and result ${mode} handles a rejected result check without leaking its error`, async t => {
      watchRejections(t);
      const events = [];
      const make = checkResult => fakeWeb({
        judge: { decider: decider(), pageGuard, resultGuard: mode, checkResult },
        send: { parallel: pagesOf(text) },
        log(event, fields) { if (event === "result_guard") events.push(fields); },
      });
      const expected = await read(make(), tool);
      assert.match(expected.message, /PAGE-A/);
      let checks = 0;
      const web = make(async () => { if (++checks === 1) throw new Error("CHECK-A"); });
      const first = await read(web, tool);
      if (mode === "gate") {
        assert.equal(first.retryable, true);
        assert.match(first.message, /page guard is unavailable.*retry/i);
        assert.doesNotMatch(first.message, /PAGE-A|CHECK-A/);
        assert.deepEqual(await read(web, tool), expected);
        assert.equal(checks, 2);
      } else {
        assert.deepEqual(first, expected);
        assert.equal(checks, 1);
      }
      assert.deepEqual(events, [{ mode, surface: "web", tool, harm: "unjudged", action: mode === "gate" ? "withhold" : "would_withhold" }]);
    });
  }
}

test("a rejected shared page check leaves no unhandled cleanup promise or cached failure", async t => {
  watchRejections(t);
  let attempts = 0;
  const web = fakeWeb({ judge: { pageGuard: "gate", decider() {
    if (++attempts === 1) throw new Error("JUDGE-A");
    return decider();
  } } });
  await assert.rejects(web.guardRead(page), /JUDGE-A/);
  await tick();
  assert.match((await web.guardRead(page)).show(text), /PAGE-A/);
});

test("a logging failure cannot release a gated page or interrupt shadow delivery", async t => {
  watchRejections(t);
  for (const pageGuard of ["gate", "shadow"]) {
    const web = fakeWeb({
      judge: { decider: decider(), pageGuard, resultGuard: pageGuard, checkResult() { throw new Error("CHECK-A"); } },
      log(event) { if (event === "result_guard") throw new Error("LOG-A"); },
    });
    const reply = await web.guardRead(page);
    if (pageGuard === "gate") assert.equal(reply.retryable, true);
    else assert.match(reply.show(text), /PAGE-A/);
  }
});

test("web_search result moderation judges the selected hits and withholds their unsifted copy", async () => {
  const calls = [];
  const web = fakeWeb({
    judge: { decider: deciderFrom(scoringProvider().provider, { price: { requestUsd: 0.0002 } }),
      resultGuard: "gate", async checkResult(read) { calls.push(read); return { withheld: "LINE-A" }; } },
  });
  const { answer, receipt } = await web.search({ objective: "Notes", queries: ["Sample"], n: 3 });
  assert.equal(answer.error, "LINE-A");
  assert.equal(answer.results, undefined);
  assert.equal(receipt.unsifted, undefined);
  assert.equal(receipt.provider, "parallel");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tool, "web_search");
  assert.match(calls[0].text, /registry.example/);
  assert.doesNotMatch(calls[0].text, /Notes/);
});
