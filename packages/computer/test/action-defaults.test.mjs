// The durations an action takes when it names no ms, as actions.ts exports them, against where each driver declares
// them: phoned's Actions.java and UiDriver.java, computerd's desktop input.go. A caller that must answer within a
// deadline (serve's MCP computers_call) counts them before it sends a batch; a second copy that drifted would let a
// batch through that runs past it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { batchMs, DEFAULT_ACTION_MS, DEFAULT_DRAG_MS, KEY_SETTLE_MS, TAP_GAP_MS } from "../dist/index.js";

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const phoned = "daemon-android/src/core/java/ai/agentrun/phoned/";
const javaMs = (text, name) => {
	const found = new RegExp(`static final long ${name} = ([0-9_]+);`).exec(text);
	assert.ok(found, `${name} is declared`);
	return Number(found[1].replaceAll("_", ""));
};

test("the defaults are the drivers' own: phoned's long press, swipe, pinch, double-tap gap and ui.act drag, computerd's key settle", () => {
	const actions = source(`${phoned}Actions.java`);
	assert.deepEqual(DEFAULT_ACTION_MS, { long_press: javaMs(actions, "LONG_PRESS_MS"), swipe: javaMs(actions, "SWIPE_MS"), pinch: javaMs(actions, "PINCH_MS") });
	assert.equal(TAP_GAP_MS, javaMs(actions, "TAP_GAP_MS"));
	assert.equal(DEFAULT_DRAG_MS, javaMs(source(`${phoned}UiDriver.java`), "DRAG_MS"));
	const settle = /const keySettle = ([0-9]+) \* time\.Millisecond/.exec(source("daemon/internal/desktop/input.go"));
	assert.ok(settle, "keySettle is declared");
	assert.equal(KEY_SETTLE_MS, Number(settle[1]));
});

test("batchMs counts each timed action's ms, or its default when left out, a double tap's gap, and the settle before an action that follows a key", () => {
	assert.equal(batchMs([]), 0);
	assert.equal(batchMs(undefined), 0);
	assert.equal(batchMs([{ type: "wait", ms: 1000 }, { type: "hold", keys: ["a"], ms: 200 }]), 1200);
	assert.equal(batchMs([{ type: "long_press", at: [1, 1] }, { type: "long_press", at: [1, 1], ms: 50 }]), DEFAULT_ACTION_MS.long_press + 50);
	assert.equal(batchMs([{ type: "swipe", path: [[0, 0], [1, 1]] }, { type: "pinch", at: [1, 1], scale: 2 }]), DEFAULT_ACTION_MS.swipe + DEFAULT_ACTION_MS.pinch);
	assert.equal(batchMs([{ type: "tap", at: [1, 1], count: 2 }, { type: "tap", at: [1, 1] }]), TAP_GAP_MS);
	// The settle comes before the action after a key, so a key last in the batch adds none.
	assert.equal(batchMs([{ type: "key", keys: ["a"] }, { type: "key", keys: ["b"] }, { type: "click" }]), 2 * KEY_SETTLE_MS);
	assert.equal(batchMs([{ type: "click" }, { type: "key", keys: ["a"] }]), 0);
	// An ms on an action that is not timed is no duration; an ms that is not a number counts as left out.
	assert.equal(batchMs([{ type: "click", ms: 5000 }, { type: "long_press", at: [1, 1], ms: "9" }, "junk", null]), DEFAULT_ACTION_MS.long_press);
});
