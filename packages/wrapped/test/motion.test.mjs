import assert from "node:assert/strict";
import test from "node:test";
import {
  WRAPPED_CARD_ENTRY_MS,
  WRAPPED_CARD_EXIT_MS,
  wrappedCardMotionDrawsOnce,
  wrappedCardMotionPhaseAt,
} from "../dist/wall/index.js";

test("motion timeline uses the approved entry and exit phases with a fake clock", () => {
  const entryClock = [0, 90, 450, 899, 1_799, WRAPPED_CARD_ENTRY_MS];
  assert.deepEqual(entryClock.map((time) => wrappedCardMotionPhaseAt(time)), ["entry", "entry", "entry", "entry", "entry", "hold"]);
  const exitClock = [0, 180, 519, WRAPPED_CARD_EXIT_MS];
  assert.deepEqual(exitClock.map((time) => wrappedCardMotionPhaseAt(time, "exit")), ["exit", "exit", "exit", "dark"]);
});

test("reduced motion is a single still draw and does not start an animation timeline", () => {
  assert.equal(wrappedCardMotionDrawsOnce(true), true);
  assert.equal(wrappedCardMotionDrawsOnce(false), false);
  assert.equal(wrappedCardMotionPhaseAt(0), "entry");
});
