// A provider's search takes one call ({ ask, deadline, signal?, bounds?, client? }), and every provider stops at the
// call's deadline: keyed, keyless and native alike.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as web from "./fixtures/web-entries.mjs";
import fakeExa from "./fixtures/faux-exa.mjs";

const KEY = "search-call-key-canary-7d21";
const parts = { pay: web.unmetered, now: () => 0 };
const providerOf = (id) => web.PROVIDERS.find((provider) => provider.id === id);

/** A send that waits until its request's signal stops, then fails as fetch does: with the signal's reason. When it is
 *  sent, the caller's stop is set for a second later, long after a 1 ms deadline. */
const untilStopped = (stop) => (_url, init) => new Promise((_resolve, reject) => {
  setTimeout(() => stop.abort(), 1000);
  init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
});

test("a provider's search takes the call as one object: its ask, its deadline", async () => {
  const run = providerOf("exa-keyless").make({ ...parts, send: fakeExa });
  const searched = await run.search({ ask: { objective: "widgets", queries: ["widgets"], n: 2 }, deadline: new AbortController().signal });
  assert.equal(searched.answer.error, undefined, "it answered");
  assert.deepEqual([searched.answer.objective, searched.answer.queries, searched.answer.results.length], ["widgets", ["widgets"], 2]);
});

test("a keyed provider's search stops at the call's deadline (TIMEOUT), not at the caller's later stop (STOPPED)", async () => {
  const words = { parallel: "Parallel's search did not answer before the search's time ran out", exa: "Exa's search did not answer in time", firecrawl: "Firecrawl's search did not answer in time" };
  for (const [provider, timeout] of Object.entries(words)) {
    const stop = new AbortController();
    const w = web.createWeb({ order: { search: [provider], fetch: [] }, keys: { [provider]: KEY }, send: { [provider]: untilStopped(stop) } });
    const { receipt } = await w.search({ objective: "widgets" }, { signal: stop.signal, bounds: { searchMs: 1 } });
    assert.deepEqual(receipt.tries[0].failure, { class: "infra", code: "TIMEOUT", message: timeout }, `${provider}: the deadline ran out first`);
  }
});

test("a native search is handed the call's deadline as its signal", async () => {
  const native = (_query, _n, signal) => new Promise((resolve) => {
    if (!signal) return resolve({ answer: { error: "no signal" } });
    signal.addEventListener("abort", () => resolve({ answer: { error: signal.reason.name } }), { once: true });
  });
  const w = web.createWeb({ order: { search: ["native"], fetch: [] }, native });
  const bounded = await w.search({ objective: "widgets" }, { bounds: { searchMs: 1 } });
  assert.equal(bounded.answer.error, "TimeoutError", "the deadline ran out");
  const stop = new AbortController();
  const asked = w.search({ objective: "widgets" }, { signal: stop.signal, bounds: { searchMs: 600_000 } });
  setImmediate(() => stop.abort());
  assert.equal((await asked).answer.error, "AbortError", "the caller stopped it");
});
