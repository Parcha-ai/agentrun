// The batch check of input.actions: the shape, the length, every key against KEYS, each action's group against what is
// declared, and the summed wait and hold. The implementer runs it before any action; a caller can run it early; the
// in-process clients of daemon none use it as their check.
import { type Group, type InputAction, type InputActionsResult, KEYS, MAX_ACTIONS, MAX_BATCH_WAIT_MS, MAX_KEY_REPEAT } from "./protocol.js";

export type ActionFailure = NonNullable<InputActionsResult["failed"]>;

export interface CheckActionsOptions {
	/** Whether the implementer can scroll by pixels; X11's core wheel events are clicks. Default true. */
	pixelScroll?: boolean;
}

const KEY_NAMES: ReadonlySet<string> = new Set(KEYS);
const BUTTONS = new Set(["left", "right", "middle"]);
const PHONE_BUTTONS = new Set(["back", "home", "app_switch"]);

/** The group each action type needs; wait needs any input group. */
const GROUP_OF: Record<InputAction["type"], Group | "input"> = {
	move: "input.pointer",
	down: "input.pointer",
	up: "input.pointer",
	click: "input.pointer",
	drag: "input.pointer",
	scroll: "input.pointer",
	key: "input.keys",
	hold: "input.keys",
	type: "input.keys",
	tap: "input.touch",
	long_press: "input.touch",
	swipe: "input.touch",
	pinch: "input.touch",
	button: "input.touch",
	wait: "input",
};

/** The most characters one type action takes: computerd's MaxTypeRunes (daemon/internal/desktop/check.go). */
export const MAX_TYPE_CHARACTERS = 64 << 10;

/** The actions whose ms is a duration, checked by shapeOf and summed toward MAX_BATCH_WAIT_MS. */
const TIMED: ReadonlySet<InputAction["type"]> = new Set(["wait", "hold", "long_press", "swipe", "pinch"]);

/** How long a long press, a swipe and a pinch take when they name no ms: phoned's LONG_PRESS_MS, SWIPE_MS and
 *  PINCH_MS (daemon-android Actions.java). A test reads them there. */
export const DEFAULT_ACTION_MS: Readonly<Record<"long_press" | "swipe" | "pinch", number>> = { long_press: 800, swipe: 300, pinch: 400 };
/** The pause between the two taps of a double tap: phoned's TAP_GAP_MS (Actions.java). */
export const TAP_GAP_MS = 60;
/** How long a batch waits before an action that follows a key action: computerd's keySettle (daemon/internal/desktop
 *  input.go). */
export const KEY_SETTLE_MS = 100;
/** How long a ui.act drag step takes when it names no ms: phoned's DRAG_MS (UiDriver.java); a Mac's takes 0. */
export const DEFAULT_DRAG_MS = 300;
/** How long a ui.act right click holds its touch on a phone, in the foreground (UiDriver.java). */
export const UI_RIGHT_CLICK_MS = 800;
/** The pause between the taps of a ui.act click with a count, on a phone, in the foreground (UiDriver.java). */
export const UI_CLICK_GAP_MS = 60;
/** The pause after each swipe of a ui.act scroll, on a phone, in the foreground (UiDriver.java). */
export const UI_SCROLL_GAP_MS = 30;
/** How long a phone reads its window back after a ui.act step for a sign it landed: phoned's Settle.SIGN_MS. */
export const UI_SIGN_MS = 400;
/** How long a phone's ui.act type step waits, in the foreground, for the field it types into to take the focus: 10
 *  reads 50 ms apart (UiDriver.java). */
export const UI_TYPE_FOCUS_MS = 500;

/** How long a ui.act's steps hold a phone at least: after each step, UI_SIGN_MS waiting for a sign it landed (a scroll
 *  that moves nothing waits for none); each drag's ms (DEFAULT_DRAG_MS when it names none); and, when the act allows the
 *  foreground (where a phone touches instead of asking the app), a right click's UI_RIGHT_CLICK_MS, UI_CLICK_GAP_MS
 *  between a click's taps, UI_TYPE_FOCUS_MS for a field typed into to take the focus, and a scroll's swipe: its larger of
 *  |dx| and |dy| in ms, DEFAULT_DRAG_MS at least, then UI_SCROLL_GAP_MS. A phone's pixel density makes a scroll longer
 *  (its swipes move device pixels), so a scroll counts at least this. Without the foreground those steps are the app's
 *  own actions, which hold no touch. Not counted: the keystrokes of a typed text, and a step that brings another app in
 *  front, which reads that app's window for up to MAX_SETTLE_MS instead. A step that is not an object counts 0. */
export function actStepsMs(steps: unknown, foreground: boolean): number {
	if (!Array.isArray(steps)) return 0;
	return steps.reduce<number>((sum, step) => {
		if (typeof step !== "object" || step === null) return sum;
		const one = step as Record<string, unknown>;
		if ("drag" in one) return sum + UI_SIGN_MS + (typeof one.ms === "number" ? one.ms : DEFAULT_DRAG_MS);
		if ("scroll" in one) {
			const move = Math.max(Math.abs(typeof one.dx === "number" ? one.dx : 0), Math.abs(typeof one.dy === "number" ? one.dy : 0));
			return move === 0 ? sum : sum + UI_SIGN_MS + (foreground ? Math.max(DEFAULT_DRAG_MS, move) + UI_SCROLL_GAP_MS : 0);
		}
		if ("click" in one && foreground) return sum + UI_SIGN_MS + (one.button === "right" ? UI_RIGHT_CLICK_MS : typeof one.count === "number" && one.count > 1 ? (one.count - 1) * UI_CLICK_GAP_MS : 0);
		if ("type" in one && foreground && one.into !== undefined) return sum + UI_SIGN_MS + UI_TYPE_FOCUS_MS;
		return sum + UI_SIGN_MS;
	}, 0);
}

/** How long a batch of input actions takes at least, the most any driver waits by its own count: each timed action's
 *  ms, or DEFAULT_ACTION_MS when it names none (a wait or hold without one is refused), TAP_GAP_MS in a double tap,
 *  and KEY_SETTLE_MS before each action that follows a key action. Not counted: the moves, presses and keystrokes
 *  themselves, and the few ms a driver paces them by. An entry that is not an action counts 0. */
export function batchMs(actions: unknown): number {
	if (!Array.isArray(actions)) return 0;
	return actions.reduce<number>((sum, action, index) => {
		if (typeof action !== "object" || action === null) return sum;
		const { type, ms, count } = action as Record<string, unknown>;
		const before = actions[index - 1] as Record<string, unknown> | null | undefined;
		const settle = typeof before === "object" && before?.type === "key" ? KEY_SETTLE_MS : 0;
		const own = TIMED.has(type as InputAction["type"])
			? typeof ms === "number" ? ms : (DEFAULT_ACTION_MS[type as keyof typeof DEFAULT_ACTION_MS] ?? 0)
			: type === "tap" && count === 2 ? TAP_GAP_MS : 0;
		return sum + settle + own;
	}, 0);
}

/** Whether key is a name in KEYS or one printable ASCII character (0x21-0x7e). */
export function isKey(key: unknown): boolean {
	if (typeof key !== "string") return false;
	if (KEY_NAMES.has(key)) return true;
	return key.length === 1 && key.charCodeAt(0) >= 0x21 && key.charCodeAt(0) <= 0x7e;
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isMs = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isPoint = (value: unknown) => Array.isArray(value) && value.length === 2 && value.every(isNumber);
const isPath = (value: unknown) => Array.isArray(value) && value.length >= 2 && value.every(isPoint);
const show = (value: unknown) => JSON.stringify(value) ?? String(value);

/** What is wrong with one action's shape, in words, or undefined. Keys are checked apart, as `invalid` too. */
function shapeOf(action: Record<string, unknown>): string | undefined {
	const has = (field: string) => action[field] !== undefined;
	const button = () => (has("button") && !BUTTONS.has(action.button as string) ? `button ${show(action.button)} is not left, right or middle` : undefined);
	const at = (required: boolean) => ((required || has("at")) && !isPoint(action.at) ? `at ${show(action.at)} is not a point [x, y]` : undefined);
	const ms = (required: boolean) => ((required || has("ms")) && !isMs(action.ms) ? `ms ${show(action.ms)} is not a whole number of milliseconds` : undefined);
	const keys = (required: boolean) =>
		(required || has("keys")) && !(Array.isArray(action.keys) && (!required || action.keys.length > 0)) ? `keys ${show(action.keys)} is not a list of keys` : undefined;
	switch (action.type) {
		case "move":
			return at(true);
		case "down":
		case "up":
			return button();
		case "click":
			return at(false) ?? button() ?? (has("count") && ![1, 2, 3].includes(action.count as number) ? `count ${show(action.count)} is not 1, 2 or 3` : undefined) ?? keys(false);
		case "drag":
			return (!isPath(action.path) ? "path is not a list of 2 or more points" : undefined) ?? button() ?? keys(false);
		case "scroll":
			return (
				at(false) ??
				(["dx", "dy"].find((d) => has(d) && !isNumber(action[d])) !== undefined ? "dx and dy are numbers" : undefined) ??
				(action.unit !== "clicks" && action.unit !== "px" ? `unit ${show(action.unit)} is not clicks or px` : undefined) ??
				keys(false)
			);
		case "key":
			return keys(true) ?? (has("repeat") && !(Number.isSafeInteger(action.repeat) && (action.repeat as number) > 0) ? `repeat ${show(action.repeat)} is not a whole number above 0` : undefined);
		case "hold":
			return keys(true) ?? ms(true);
		case "type":
			return typeof action.text !== "string" ? "text is not a string" : undefined;
		case "tap":
			return at(true) ?? (has("count") && ![1, 2].includes(action.count as number) ? `count ${show(action.count)} is not 1 or 2` : undefined);
		case "long_press":
			return at(true) ?? ms(false);
		case "swipe":
			return (!isPath(action.path) ? "path is not a list of 2 or more points" : undefined) ?? ms(false);
		case "pinch":
			return at(true) ?? (!(isNumber(action.scale) && action.scale > 0) ? `scale ${show(action.scale)} is not a number above 0` : undefined) ?? ms(false);
		case "button":
			return !PHONE_BUTTONS.has(action.name as string) ? `name ${show(action.name)} is not back, home or app_switch` : undefined;
		case "wait":
			return ms(true);
		default:
			return `type ${show(action.type)} is not an input action`;
	}
}

/**
 * The first reason the whole batch must not run, with its index, or undefined when it may. Nothing runs on a failure:
 * the reply is { done: 0, failed }. The batch's shape and length come first, then each action in order: its shape
 * (`invalid`), its keys (`invalid`), its group against groups (`unsupported`), a pixel scroll where there is none
 * (`unsupported`), a key's repeat over MAX_KEY_REPEAT (`limit`), a type's text over MAX_TYPE_CHARACTERS (`limit`), and
 * the summed durations (`limit`).
 */
export function checkActions(actions: unknown, groups: readonly Group[], { pixelScroll = true }: CheckActionsOptions = {}): ActionFailure | undefined {
	if (!Array.isArray(actions)) return { index: 0, kind: "invalid", message: "actions is not a list" };
	if (actions.length > MAX_ACTIONS) return { index: MAX_ACTIONS, kind: "limit", message: `a batch holds at most ${MAX_ACTIONS} actions; this one has ${actions.length}` };
	const input = groups.some((group) => group.startsWith("input."));
	let waited = 0;
	for (const [index, action] of actions.entries()) {
		if (typeof action !== "object" || action === null || Array.isArray(action)) return { index, kind: "invalid", message: `action ${index} is not an object` };
		const given = action as Record<string, unknown>;
		const shape = shapeOf(given);
		if (shape !== undefined) return { index, kind: "invalid", message: `action ${index} (${show(given.type)}): ${shape}` };
		// By index, not by value: the bad key may itself be undefined.
		const keys: unknown[] = Array.isArray(given.keys) ? given.keys : [];
		const bad = keys.findIndex((key) => !isKey(key));
		if (bad !== -1) {
			return { index, kind: "invalid", message: `action ${index}: ${show(keys[bad])} is not a key: a key is a name in KEYS or one printable ASCII character` };
		}
		const type = given.type as InputAction["type"];
		const group = GROUP_OF[type];
		if (group === "input" ? !input : !groups.includes(group)) {
			return { index, kind: "unsupported", message: `action ${index} (${type}) needs ${group === "input" ? "an input group" : group}, which this computer does not declare` };
		}
		if (type === "scroll" && given.unit === "px" && !pixelScroll) {
			return { index, kind: "unsupported", message: `action ${index}: this computer scrolls by clicks, not pixels` };
		}
		if (type === "key" && (given.repeat as number | undefined) !== undefined && (given.repeat as number) > MAX_KEY_REPEAT) {
			return { index, kind: "limit", message: `action ${index}: repeat ${given.repeat} is over ${MAX_KEY_REPEAT}` };
		}
		if (type === "type") {
			const characters = [...(given.text as string)].length;
			if (characters > MAX_TYPE_CHARACTERS) return { index, kind: "limit", message: `action ${index}: text of ${characters} characters; one type takes at most ${MAX_TYPE_CHARACTERS}` };
		}
		// Every duration counts: wait and hold, and the ms of a long press, a swipe or a pinch. Only these five: shapeOf
		// checks ms on them alone, so an ms on any other action (which may be negative) never enters the sum.
		if (TIMED.has(type) && given.ms !== undefined) {
			waited += given.ms as number;
			if (waited > MAX_BATCH_WAIT_MS) return { index, kind: "limit", message: `the batch's durations reach ${waited} ms at action ${index}, over ${MAX_BATCH_WAIT_MS} ms` };
		}
	}
	return undefined;
}
