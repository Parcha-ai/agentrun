// A breaker is tripped by a limit alone (Breaker.trip), never by a made-up search: a failed read's limit (readerOf) and a
// hold known at the start (WebConfig.holds) trip it so. A call it holds is told web_search's words (Breaker.heldWords).
// The call's one deadline is SEARCH_MS, and a provider whose search the deadline ends says so, never its own bound.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as web from "./fixtures/web-entries.mjs";
import * as search from "../dist/search.js";

const NOW = Date.UTC(2026, 0, 1, 12, 0, 0);
const QUOTA = { kind: "quota" };
const RATE = { kind: "rate", retryAfter: 30 };
const KEY_WIDE = { class: "quota", code: "HTTP_402", message: "spent", covers: "key" };

/** A breaker that records what reaches it: each trip, and each search read. Its state is a real searchBreaker's. */
function recording(now = () => NOW) {
  const inner = web.searchBreaker(now);
  const trips = [];
  const reads = [];
  const breaker = {
    ...inner,
    read: (searched) => (reads.push(searched), inner.read(searched)),
    trip: (limit, failure) => (trips.push(failure === undefined ? [limit] : [limit, failure]), inner.trip(limit, failure)),
  };
  return { breaker, trips, reads };
}

test("a breaker tripped by a limit holds as a search meeting it would: a quota turns it off, a rate limit opens its wait; heldWords says so in web_search's words", () => {
  const off = web.searchBreaker(() => NOW);
  assert.equal(off.trip(QUOTA), undefined);
  assert.deepEqual([off.off(), off.heldWords(), off.holding()], [true, search.SEARCH_UNAVAILABLE, { kind: "quota", until: Number.POSITIVE_INFINITY }]);
  const waiting = web.searchBreaker(() => NOW);
  waiting.trip(RATE);
  assert.deepEqual([waiting.off(), waiting.left(), waiting.heldWords(), waiting.holding()], [false, 30_000, search.searchBusy(30), { kind: "rate", until: NOW + 30_000 }]);
  const open = web.searchBreaker(() => NOW);
  assert.equal(open.heldWords(), undefined, "an open breaker holds nothing");
  assert.equal("held" in open, false, "held is the reader's word alone");
});

test("a tool's breaker joined with its key's: a trip whose failure covers the key trips both, any other the tool's alone", () => {
  const own = recording();
  const key = recording();
  const joined = search.withKeyBreaker(own.breaker, key.breaker);
  joined.trip(RATE);
  assert.deepEqual([own.trips, key.trips], [[[RATE]], []]);
  joined.trip(QUOTA, KEY_WIDE);
  assert.deepEqual([own.trips, key.trips], [[[RATE], [QUOTA, KEY_WIDE]], [[QUOTA, KEY_WIDE]]]);
  assert.equal(joined.heldWords(), search.SEARCH_UNAVAILABLE);
});

test("a failed read's limit trips the reader's breaker with the limit and its failure, never a made-up search", async () => {
  const { breaker, trips, reads } = recording();
  const failure = { class: "rate", code: "HTTP_429", message: "limited" };
  const run = { read: async () => ({ error: "limited", failure, limit: RATE }) };
  await web.readerOf(run, breaker).read("https://example.com/", {});
  assert.deepEqual([trips, reads], [[[RATE, failure]], []]);
});

test("a hold known at the start trips the call's own breaker with its limit, never a made-up search", async () => {
  const made = new Map();
  const breakers = (name) => (made.has(name) ? made : made.set(name, recording())).get(name).breaker;
  const w = web.createWeb({ order: { search: ["exa-keyless"], fetch: [] }, holds: [{ provider: "exa-keyless", tool: "search", kind: "quota", until: Number.POSITIVE_INFINITY }], send: { "exa-keyless": async () => assert.fail("a held provider is not asked") } });
  const { answer, receipt } = await w.search({ objective: "widgets" }, { breakers });
  const own = made.get("exa-keyless");
  assert.deepEqual([own.trips, own.reads], [[[QUOTA]], []]);
  assert.deepEqual(receipt.tries.map(({ provider, outcome, failure }) => [provider, outcome, failure?.message]), [["exa-keyless", "held", search.SEARCH_UNAVAILABLE]]);
  assert.equal(answer.error, search.SEARCH_UNAVAILABLE);
});

test("the call's one deadline is SEARCH_MS, for every backend", () => {
  assert.equal(search.SEARCH_MS, 60_000);
  assert.equal(search.KEYLESS_SEARCH_MS, undefined, "the keyless name is gone");
});

test("a search the call's deadline ends says the search's time ran out, never its own bound: Parallel and keyless Exa", async () => {
  const untilStopped = (_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  const cases = [
    ["parallel", { keys: { parallel: "breaker-trip-key-canary-51c0" } }, "Parallel's search did not answer before the search's time ran out"],
    ["exa-keyless", {}, "Exa's search did not answer before the search's time ran out"],
  ];
  for (const [provider, more, words] of cases) {
    const w = web.createWeb({ order: { search: [provider], fetch: [] }, send: { [provider]: untilStopped }, ...more });
    const { receipt } = await w.search({ objective: "widgets" }, { bounds: { searchMs: 1 } });
    assert.deepEqual([receipt.tries[0].failure.code, receipt.tries[0].failure.message], ["TIMEOUT", words], provider);
  }
});
