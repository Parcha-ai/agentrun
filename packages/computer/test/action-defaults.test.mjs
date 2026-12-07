// The durations an action takes when it names no ms, as actions.ts exports them, against where each driver declares
// them: phoned's Actions.java and UiDriver.java, computerd's desktop input.go. A caller that must answer within a
// deadline (serve's MCP computers_call) counts them before it sends a batch; a second copy that drifted would let a
// batch through that runs past it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { actStepsMs, batchMs, DEFAULT_ACTION_MS, DEFAULT_DRAG_MS, KEY_SETTLE_MS, TAP_GAP_MS, UI_CLICK_GAP_MS, UI_RIGHT_CLICK_MS, UI_SCROLL_GAP_MS, UI_SIGN_MS, UI_TYPE_FOCUS_MS } from "../dist/index.js";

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

test("a ui.act's foreground steps hold the phone as UiDriver.java runs them: a right click's touch, the gap between a click's taps, the pause after a scroll's swipe", () => {
	const ui = source(`${phoned}UiDriver.java`);
	const right = /if \(s\.right\) \{\s*device\.input\(\)\.touch\(new int\[\]\[\] \{at, at\}, ([0-9]+)\);/.exec(ui);
	assert.ok(right, "a right click is one held touch");
	assert.equal(UI_RIGHT_CLICK_MS, Number(right[1]));
	const gap = /for \(int i = 0; i < s\.count; i\+\+\) \{\s*if \(i > 0\) clock\.sleep\(([0-9]+)\);/.exec(ui);
	assert.ok(gap, "a click's taps are paced");
	assert.equal(UI_CLICK_GAP_MS, Number(gap[1]));
	const swipe = /touch\(new int\[\]\[\] \{\{fromX, fromY\}, \{toX, toY\}, \{toX, toY\}\}, Math\.max\(DRAG_MS, Math\.max\(Math\.abs\(mx\), Math\.abs\(my\)\)\)\);[\s\S]{0,120}?clock\.sleep\(([0-9]+)\);/.exec(ui);
	assert.ok(swipe, "a scroll's swipe lasts its larger move in ms, DRAG_MS at least, then pauses");
	assert.equal(UI_SCROLL_GAP_MS, Number(swipe[1]));
	// After a step, the window is read back until it shows the step landed, SIGN_MS at most (Settle.java); every step
	// kind waits so, except a scroll that moves nothing, which answers at once.
	assert.equal(UI_SIGN_MS, javaMs(source(`${phoned}Settle.java`), "SIGN_MS"));
	assert.match(ui, /if \(clock\.now\(\) - start >= Settle\.SIGN_MS\) return landedInFront\(start\);/);
	for (const kind of ["press", "set", "perform", "click", "type", "key", "nav", "scroll", "drag"]) assert.ok(new RegExp(`\\{"${kind}"`).test(ui), `${kind} is a step`);
	assert.match(ui, /if \(s\.dx == 0 && s\.dy == 0\) return answer\(/);
	// A type into a field, in the foreground, reads its focus up to tries times, pausing between reads.
	const focus = /for \(int tries = 0; !focusedNow && tries < ([0-9]+); tries\+\+\) \{\s*focusedNow = into\.refresh\(\) && into\.focused\(\);\s*if \(!focusedNow\) device\.clock\(\)\.sleep\(([0-9]+)\);/.exec(ui);
	assert.ok(focus, "a typed field's focus is waited for");
	assert.equal(UI_TYPE_FOCUS_MS, Number(focus[1]) * Number(focus[2]));
});

test("actStepsMs counts each step's wait for a sign, every drag's ms (DEFAULT_DRAG_MS left out), and with foreground a right click, a click's tap gaps, a typed field's focus and a scroll's swipe", () => {
	assert.equal(actStepsMs(undefined, true), 0);
	assert.equal(actStepsMs([{ drag: [[0, 0], [1, 1]] }, { drag: [[0, 0], [1, 1]], ms: 50 }], false), DEFAULT_DRAG_MS + 50 + 2 * UI_SIGN_MS);
	// Seven steps that wait for a sign; a scroll that moves nothing waits for none; entries that are no step count 0.
	const steps = [{ click: [1, 1], button: "right" }, { click: "e1", count: 3 }, { click: "e2" }, { scroll: [1, 1], dy: -2000 }, { scroll: "e3", dx: 10 }, { scroll: "e4" }, { press: "e5" }, { type: "hi", into: "e6" }, "junk", null];
	assert.equal(actStepsMs(steps, false), 7 * UI_SIGN_MS);
	assert.equal(actStepsMs(steps, true), 7 * UI_SIGN_MS + UI_RIGHT_CLICK_MS + 2 * UI_CLICK_GAP_MS + (2000 + UI_SCROLL_GAP_MS) + (DEFAULT_DRAG_MS + UI_SCROLL_GAP_MS) + UI_TYPE_FOCUS_MS);
	// A type with no field named types where the focus is: nothing to wait for.
	assert.equal(actStepsMs([{ type: "hi" }], true), UI_SIGN_MS);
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
