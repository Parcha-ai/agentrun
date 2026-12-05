// The breaker's states as its callers see them (searchBreaker read against a fake clock): open, waiting out a rate
// limit, off until a reset or for good, both at once, and "a marked limit already waited". Each case pins what heldWords(),
// holding(), off() and left() say, and what read() answers the call that met the limit, so a rewrite of the breaker's
// state keeps every one. The fetch side (readerOf) says the same hold in its own words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readerOf } from "../dist/provider.js";
import { searchBreaker, withKeyBreaker } from "../dist/search.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const UNAVAILABLE = "search is unavailable for the rest of this run; answer from what you have";
const busy = (s) => `search is busy; try again in ${s} s, or answer from what you have`;
const FAIL = { error: "the provider's search failed" };
const FOUND = { provider: "exa-keyless", objective: "q", queries: ["q"], results: [{ url: "https://example.com/", title: "t", snippet: "s" }] };
const EXA_RATE = () => ({ kind: "rate", repeatIsQuota: true });

/** A breaker on a clock the test moves, and what it says now. */
function clocked() {
  const clock = { now: NOW };
  const breaker = searchBreaker(() => clock.now);
  const says = () => ({ heldWords: breaker.heldWords(), holding: breaker.holding(), off: breaker.off(), left: breaker.left() });
  return { clock, breaker, says };
}

test("open: nothing held, nothing holding, not off, no wait left; a success or a failure meeting no limit answers itself", () => {
  const { breaker, says } = clocked();
  assert.deepEqual(says(), { heldWords: undefined, holding: undefined, off: false, left: 0 });
  assert.equal(breaker.read({ answer: FOUND }), FOUND);
  assert.equal(breaker.read({ answer: FAIL }), FAIL);
  assert.deepEqual(says(), { heldWords: undefined, holding: undefined, off: false, left: 0 });
});

test("waiting: a rate limit opens its wait, held in search's busy words, holding as a rate limit until the wait ends", () => {
  const { clock, breaker, says } = clocked();
  assert.deepEqual(breaker.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 30 } }), { error: busy(30) });
  assert.deepEqual(says(), { heldWords: busy(30), holding: { kind: "rate", until: NOW + 30_000 }, off: false, left: 30_000 });
  clock.now += 29_999;
  assert.deepEqual(says(), { heldWords: busy(1), holding: { kind: "rate", until: NOW + 30_000 }, off: false, left: 1 });
  clock.now += 1;
  assert.deepEqual(says(), { heldWords: undefined, holding: undefined, off: false, left: 0 }, "at its end: open");
});

test("waiting: a wait of none (a Retry-After date already passed) holds nothing, and the call answers the provider's words", () => {
  const { breaker, says } = clocked();
  const limit = { kind: "rate", retryAfter: new Date(NOW - 5_000).toUTCString() };
  assert.equal(breaker.read({ answer: FAIL, limit }), FAIL);
  assert.deepEqual(says(), { heldWords: undefined, holding: undefined, off: false, left: 0 });
});

test("off: a quota naming no reset is off for good, a quota naming one until it, a rate limit past 15 minutes until its wait ends", () => {
  const forGood = clocked();
  assert.deepEqual(forGood.breaker.read({ answer: FAIL, limit: { kind: "quota" } }), { error: UNAVAILABLE });
  assert.deepEqual(forGood.says(), { heldWords: UNAVAILABLE, holding: { kind: "quota", until: Number.POSITIVE_INFINITY }, off: true, left: 0 });
  const reset = clocked();
  reset.breaker.read({ answer: FAIL, limit: { kind: "quota", retryAfter: 600 } });
  assert.deepEqual(reset.says(), { heldWords: UNAVAILABLE, holding: { kind: "quota", until: NOW + 600_000 }, off: true, left: 0 });
  reset.clock.now += 600_000;
  assert.deepEqual(reset.says(), { heldWords: undefined, holding: undefined, off: false, left: 0 }, "at its reset: open");
  const long = clocked();
  assert.deepEqual(long.breaker.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 3_600 } }), { error: UNAVAILABLE });
  assert.deepEqual(long.says(), { heldWords: UNAVAILABLE, holding: { kind: "rate", until: NOW + 3_600_000 }, off: true, left: 0 });
});

test("off: a quota whose reset already passed turns nothing off, and the call answers the provider's words, or a wait's busy words", () => {
  const { breaker, says } = clocked();
  const passed = { kind: "quota", retryAfter: new Date(NOW - 5_000).toUTCString() };
  assert.equal(breaker.read({ answer: FAIL, limit: passed }), FAIL);
  assert.deepEqual(says(), { heldWords: undefined, holding: undefined, off: false, left: 0 });
  breaker.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 20 } });
  assert.deepEqual(breaker.read({ answer: FAIL, limit: passed }), { error: busy(20) });
});

test("off: a shorter off inside a longer one keeps the longer's end and kind; one ending as late or later takes its kind", () => {
  const { breaker, says } = clocked();
  breaker.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 3_600 } });
  breaker.read({ answer: FAIL, limit: { kind: "quota", retryAfter: 600 } });
  assert.deepEqual(says().holding, { kind: "rate", until: NOW + 3_600_000 }, "shorter quota inside a longer rate off");
  breaker.read({ answer: FAIL, limit: { kind: "quota", retryAfter: 3_600 } });
  assert.deepEqual(says().holding, { kind: "quota", until: NOW + 3_600_000 }, "the same end: the later read's kind");
  breaker.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 7_200 } });
  assert.deepEqual(says().holding, { kind: "rate", until: NOW + 7_200_000 });
  breaker.read({ answer: FAIL, limit: { kind: "quota" } });
  assert.deepEqual(says(), { heldWords: UNAVAILABLE, holding: { kind: "quota", until: Number.POSITIVE_INFINITY }, off: true, left: 0 });
});

test("off and waiting at once: off's words while it lasts, then the wait's; holding is whichever ends last; left is the wait's", () => {
  const { clock, breaker, says } = clocked();
  breaker.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 120 } });
  breaker.read({ answer: FAIL, limit: { kind: "quota", retryAfter: 30 } });
  assert.deepEqual(says(), { heldWords: UNAVAILABLE, holding: { kind: "rate", until: NOW + 120_000 }, off: true, left: 120_000 });
  clock.now += 30_000;
  assert.deepEqual(says(), { heldWords: busy(90), holding: { kind: "rate", until: NOW + 120_000 }, off: false, left: 90_000 }, "off over: the wait still holds");
  clock.now += 90_000;
  assert.deepEqual(says(), { heldWords: undefined, holding: undefined, off: false, left: 0 });
  // The other way: off first, then a wait from a call that was in flight, ending before the off.
  const other = clocked();
  other.breaker.read({ answer: FAIL, limit: { kind: "quota", retryAfter: 600 } });
  assert.deepEqual(other.breaker.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 60 } }), { error: UNAVAILABLE }, "a wait met while off answers off's words");
  assert.deepEqual(other.says(), { heldWords: UNAVAILABLE, holding: { kind: "quota", until: NOW + 600_000 }, off: true, left: 60_000 });
  // While off for good, a wait met by a call in flight still answers off's words, worded or not.
  const forGood = clocked();
  forGood.breaker.read({ answer: FAIL, limit: { kind: "quota" } });
  assert.deepEqual(forGood.breaker.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 5 } }), { error: UNAVAILABLE });
  assert.deepEqual(forGood.breaker.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 5 }, worded: true }), FAIL, "worded, within a wait: its own words even while off");
});

test("a marked limit already waited: it outlives an off that ended, and the next marked limit is a quota for good", () => {
  const { clock, breaker, says } = clocked();
  breaker.read({ answer: FAIL, limit: EXA_RATE() });
  breaker.read({ answer: FAIL, limit: { kind: "quota", retryAfter: 120 } });
  clock.now += 121_000;
  assert.deepEqual(says(), { heldWords: undefined, holding: undefined, off: false, left: 0 }, "the off and the wait over: open");
  assert.deepEqual(breaker.read({ answer: FOUND, limit: { kind: "rate", retryAfter: 1 } }), FOUND, "a call with results that met an unmarked limit");
  clock.now += 1_000;
  // That call had results: the mark is gone, so a marked limit is a wait again.
  assert.deepEqual(breaker.read({ answer: FAIL, limit: EXA_RATE() }), { error: busy(60) });
  clock.now += 60_000;
  // No success since that wait: the next marked limit turns it off for good, in search's words, whatever it said.
  assert.deepEqual(breaker.read({ answer: { error: "Exa's own words" }, limit: EXA_RATE(), worded: true }), { error: UNAVAILABLE });
  assert.deepEqual(says(), { heldWords: UNAVAILABLE, holding: { kind: "quota", until: Number.POSITIVE_INFINITY }, off: true, left: 0 });
});

test("a marked limit met by a call with results: the results stand and the mark is cleared first, so it only waits", () => {
  const { clock, breaker, says } = clocked();
  breaker.read({ answer: FAIL, limit: EXA_RATE() });
  clock.now += 61_000;
  assert.equal(breaker.read({ answer: FOUND, limit: EXA_RATE() }), FOUND);
  assert.deepEqual(says(), { heldWords: busy(60), holding: { kind: "rate", until: clock.now + 60_000 }, off: false, left: 60_000 });
  clock.now += 60_000;
  assert.deepEqual(breaker.read({ answer: FAIL, limit: EXA_RATE() }), { error: UNAVAILABLE }, "marked by that call's limit, waited, no success since");
});

test("a marked limit inside its own wait only lengthens it; an unmarked longer wait in between still counts as the marked one's", () => {
  const { clock, breaker, says } = clocked();
  breaker.read({ answer: FAIL, limit: EXA_RATE() });
  breaker.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 120 } });
  clock.now += 61_000;
  assert.deepEqual(breaker.read({ answer: FAIL, limit: EXA_RATE() }), { error: busy(60) }, "inside the longer wait: waits, 60 s from now");
  assert.deepEqual(says().holding, { kind: "rate", until: NOW + 121_000 });
  clock.now += 60_000;
  assert.deepEqual(breaker.read({ answer: FAIL, limit: EXA_RATE() }), { error: UNAVAILABLE });
});

test("only a rate limit ever opens a wait: a quota in every shape of reset, and a failure meeting no limit (a refused key, an outage), never waits", () => {
  // Limit's kinds are "quota" and "rate"; a refusal (auth, payment) or an outage is a failure with no limit.
  const resets = [undefined, 0, 30, "30", 900, 3_600, "soon", new Date(NOW + 90_000).toUTCString(), new Date(NOW - 5_000).toUTCString()];
  for (const retryAfter of resets) {
    const { clock, breaker, says } = clocked();
    breaker.read({ answer: FAIL, limit: { kind: "quota", ...(retryAfter === undefined ? {} : { retryAfter }) } });
    const now = says();
    assert.equal(now.left, 0, `quota ${String(retryAfter)}: no wait left`);
    assert.ok(now.holding === undefined || now.holding.kind === "quota", `quota ${String(retryAfter)}: held as a quota or not at all`);
    assert.ok(now.heldWords === undefined || now.heldWords === UNAVAILABLE, `quota ${String(retryAfter)}: never busy`);
    // Past any off it set: open, no wait behind it.
    if (now.holding && Number.isFinite(now.holding.until)) clock.now = now.holding.until;
    if (!now.holding || Number.isFinite(now.holding.until)) assert.deepEqual(says(), { heldWords: undefined, holding: undefined, off: false, left: 0 }, `quota ${String(retryAfter)}: past its reset`);
  }
  for (const failure of [{ class: "refused", code: "auth", message: "key refused" }, { class: "refused", code: "payment_required", message: "no credit" }, { class: "infra", code: "HTTP_503", message: "down" }]) {
    const { breaker, says } = clocked();
    assert.equal(breaker.read({ answer: FAIL, failure }), FAIL);
    assert.deepEqual(says(), { heldWords: undefined, holding: undefined, off: false, left: 0 }, failure.code);
  }
});

test("a key breaker joined with a tool's: a limit covering the key trips both, any other the tool's alone; heldWords, off, left and holding read both", () => {
  const clock = { now: NOW };
  const own = searchBreaker(() => clock.now);
  const key = searchBreaker(() => clock.now);
  const joined = withKeyBreaker(own, key);
  joined.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 30 }, failure: { class: "rate", code: "RATE", message: "m" } });
  assert.deepEqual([own.holding(), key.holding()], [{ kind: "rate", until: NOW + 30_000 }, undefined]);
  joined.read({ answer: FAIL, limit: { kind: "quota", retryAfter: 600 }, failure: { class: "quota", code: "Q", message: "m", covers: "key" } });
  assert.deepEqual([own.holding(), key.holding()], [{ kind: "quota", until: NOW + 600_000 }, { kind: "quota", until: NOW + 600_000 }]);
  const other = searchBreaker(() => clock.now);
  const waitOnly = withKeyBreaker(other, key);
  other.read({ answer: FAIL, limit: { kind: "rate", retryAfter: 30 } });
  assert.deepEqual({ heldWords: waitOnly.heldWords(), off: waitOnly.off(), left: waitOnly.left(), holding: waitOnly.holding() }, { heldWords: busy(30), off: true, left: 30_000, holding: { kind: "quota", until: NOW + 600_000 } }, "the tool's words first, the key's off");
});

test("a fetch's reader says the breaker's hold in its own words: the kind, code HELD, and until when; a read's limit trips the breaker; unready comes first", async () => {
  const clock = { now: NOW };
  const breaker = searchBreaker(() => clock.now);
  let unready;
  const limited = { error: "rate-limited", failure: { class: "rate", code: "RATE_LIMITED", message: "rate-limited" }, limit: { kind: "rate", retryAfter: 90 } };
  const reader = readerOf({ read: async () => limited, unready: () => unready }, breaker);
  assert.equal(reader.held(), undefined);
  assert.equal(await reader.read("https://example.com/", {}), limited);
  assert.deepEqual(reader.holding(), { kind: "rate", until: NOW + 90_000 });
  assert.deepEqual(reader.held(), { class: "rate", code: "HELD", message: "not tried: rate-limited until 12:02 UTC" });
  assert.equal(breaker.heldWords(), busy(90), "the same breaker holds search, in search's words");
  breaker.read({ answer: FAIL, limit: { kind: "quota" } });
  assert.deepEqual(reader.held(), { class: "quota", code: "HELD", message: "not tried: out of quota for the rest of this run" });
  unready = { class: "refused", code: "NO_KEY", message: "no key" };
  assert.equal(reader.held(), unready);
});
