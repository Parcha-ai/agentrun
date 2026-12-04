// The breaker's state machine as pure functions (search.ts): next(state, limit | "answered", now) gives the state after a
// call met a limit or a search answered; holdingOf says what holds it at a time, searchWords what web_search says for
// it. No clock, no mutation: the same state and event give the same state.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as search from "../dist/search.js";

// Read at each call, so each test fails on its own until the pure breaker exists.
const BREAKER_OPEN = search.BREAKER_OPEN;
const next = (...args) => search.next(...args);
const holdingOf = (...args) => search.holdingOf(...args);
const searchWords = (...args) => search.searchWords(...args);

const T = Date.parse("2026-12-01T12:00:00Z");
const UNAVAILABLE = "search is unavailable for the rest of this run; answer from what you have";
const EXA_RATE = Object.freeze({ kind: "rate", repeatIsQuota: true });
const deepFreeze = (value) => {
  if (value && typeof value === "object") for (const one of Object.values(Object.freeze(value))) deepFreeze(one);
  return value;
};
const waiting = (until, marked = false) => deepFreeze({ state: "waiting", until, marked });
const off = (until, kind, under = BREAKER_OPEN) => deepFreeze({ state: "off", until, kind, under });

test("open: a rate limit opens a wait (60 s when it names none), a marked one marked; a wait of none stays open", () => {
  assert.deepEqual(BREAKER_OPEN, { state: "open", marked: false });
  assert.deepEqual(next(BREAKER_OPEN, { kind: "rate" }, T), waiting(T + 60_000));
  assert.deepEqual(next(BREAKER_OPEN, { kind: "rate", retryAfter: "30" }, T), waiting(T + 30_000));
  assert.deepEqual(next(BREAKER_OPEN, EXA_RATE, T), waiting(T + 60_000, true));
  assert.deepEqual(next(BREAKER_OPEN, { kind: "rate", retryAfter: new Date(T - 1_000).toUTCString() }, T), BREAKER_OPEN);
});

test("open: a quota turns it off until its reset or for good, a rate limit past 15 minutes until its wait ends; a reset already passed changes nothing", () => {
  assert.deepEqual(next(BREAKER_OPEN, { kind: "quota" }, T), off(Number.POSITIVE_INFINITY, "quota"));
  assert.deepEqual(next(BREAKER_OPEN, { kind: "quota", retryAfter: 600 }, T), off(T + 600_000, "quota"));
  assert.deepEqual(next(BREAKER_OPEN, { kind: "rate", retryAfter: 901 }, T), off(T + 901_000, "rate"));
  assert.deepEqual(next(BREAKER_OPEN, { kind: "rate", retryAfter: 900 }, T), waiting(T + 900_000), "15 minutes itself is a wait");
  assert.deepEqual(next(BREAKER_OPEN, { kind: "quota", retryAfter: new Date(T - 1_000).toUTCString() }, T), BREAKER_OPEN);
});

test("waiting: a shorter wait never shrinks it, a longer one lengthens it; once it has passed it is open again", () => {
  assert.deepEqual(next(waiting(T + 60_000), { kind: "rate", retryAfter: 2 }, T + 50), waiting(T + 60_000));
  assert.deepEqual(next(waiting(T + 60_000), { kind: "rate", retryAfter: 120 }, T), waiting(T + 120_000));
  assert.deepEqual(next(waiting(T), { kind: "rate", retryAfter: 2 }, T), waiting(T + 2_000), "a passed wait is no floor");
  assert.deepEqual(next(waiting(T + 60_000), { kind: "quota" }, T), off(Number.POSITIVE_INFINITY, "quota", waiting(T + 60_000)), "off, the wait kept under it");
});

test("a marked limit after its marked wait has passed, no search answering since: off for good as a quota; inside the wait it only waits", () => {
  assert.deepEqual(next(waiting(T, true), EXA_RATE, T), off(Number.POSITIVE_INFINITY, "quota", deepFreeze({ state: "open", marked: true })));
  assert.deepEqual(next(deepFreeze({ state: "open", marked: true }), EXA_RATE, T), off(Number.POSITIVE_INFINITY, "quota", deepFreeze({ state: "open", marked: true })));
  assert.deepEqual(next(waiting(T + 1, true), EXA_RATE, T), waiting(T + 60_000, true));
  assert.deepEqual(next(deepFreeze({ state: "open", marked: true }), { kind: "rate" }, T), waiting(T + 60_000, true), "an unmarked limit keeps the mark");
  assert.deepEqual(next(BREAKER_OPEN, EXA_RATE, T), waiting(T + 60_000, true), "unmarked before: a wait");
});

test("answered: a search that answered clears the mark, under an off too, and changes nothing else", () => {
  assert.deepEqual(next(waiting(T + 60_000, true), "answered", T), waiting(T + 60_000));
  assert.deepEqual(next(deepFreeze({ state: "open", marked: true }), "answered", T), BREAKER_OPEN);
  assert.deepEqual(next(off(T + 600_000, "quota", waiting(T + 60_000, true)), "answered", T), off(T + 600_000, "quota", waiting(T + 60_000)));
  assert.deepEqual(next(BREAKER_OPEN, "answered", T), BREAKER_OPEN);
});

test("off: a shorter off inside it changes nothing, one ending as late or later replaces it; a wait goes under it; once it ends, what was under it", () => {
  const rateOff = off(T + 3_600_000, "rate");
  assert.deepEqual(next(rateOff, { kind: "quota", retryAfter: 600 }, T), rateOff);
  assert.deepEqual(next(rateOff, { kind: "quota", retryAfter: 3_600 }, T), off(T + 3_600_000, "quota"));
  assert.deepEqual(next(rateOff, { kind: "rate", retryAfter: 120 }, T), off(T + 3_600_000, "rate", waiting(T + 120_000)));
  assert.deepEqual(next(off(T + 600_000, "quota", waiting(T + 60_000, true)), { kind: "rate" }, T + 600_000), waiting(T + 660_000, true), "the off over: the wait under it, which had passed, no floor");
  assert.deepEqual(next(off(T + 600_000, "quota", deepFreeze({ state: "open", marked: true })), EXA_RATE, T + 1), off(Number.POSITIVE_INFINITY, "quota", deepFreeze({ state: "open", marked: true })), "marked and waited, while off: off for good");
});

test("holdingOf: the off's kind and end, the wait's as a rate limit, whichever ends last when both; none once passed", () => {
  assert.equal(holdingOf(BREAKER_OPEN, T), undefined);
  assert.deepEqual(holdingOf(waiting(T + 30_000), T), { kind: "rate", until: T + 30_000 });
  assert.equal(holdingOf(waiting(T + 30_000), T + 30_000), undefined);
  assert.deepEqual(holdingOf(off(T + 60_000, "quota", waiting(T + 600_000)), T), { kind: "rate", until: T + 600_000 });
  assert.deepEqual(holdingOf(off(T + 600_000, "quota", waiting(T + 60_000)), T), { kind: "quota", until: T + 600_000 });
  assert.deepEqual(holdingOf(off(T + 60_000, "rate", waiting(T + 60_000)), T), { kind: "rate", until: T + 60_000 }, "a tie: the off's");
  assert.deepEqual(holdingOf(off(T + 60_000, "quota", waiting(T + 600_000)), T + 60_000), { kind: "rate", until: T + 600_000 }, "the off over, the wait still holds");
});

test("searchWords: unavailable while off, busy for the wait's seconds left (rounded up), nothing while open", () => {
  assert.equal(searchWords(BREAKER_OPEN, T), undefined);
  assert.deepEqual(searchWords(off(Number.POSITIVE_INFINITY, "quota"), T), { error: UNAVAILABLE });
  assert.deepEqual(searchWords(off(T + 60_000, "quota", waiting(T + 600_000)), T), { error: UNAVAILABLE });
  assert.deepEqual(searchWords(off(T + 60_000, "quota", waiting(T + 600_000)), T + 60_000), { error: "search is busy; try again in 540 s, or answer from what you have" });
  assert.deepEqual(searchWords(waiting(T + 1_500), T), { error: "search is busy; try again in 2 s, or answer from what you have" });
  assert.equal(searchWords(waiting(T), T), undefined);
});
