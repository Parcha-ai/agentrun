// The one executor behind every surface: a script's `computer`, the per-step tools (computer_observe, computer_act,
// computer_screenshot) and a claim's MCP endpoint all call `surface.call(op, args)`, so they get the same value and the
// same text. On a computer with the ui group, observe and act are ui.observe and ui.act; on one without it, observe is
// a screenshot and act maps the steps at points onto input.actions (route "input", unverified, no states).
import { createHash } from "node:crypto";
import type { ComputerClient, DaemonMethod, DaemonMethods, FileEntry, FileStat, HelloResult, InputAction, Point, UiImage, UiObserveResult, UiStep, WasmEffect, WasmRunResult } from "../protocol.js";
import { isWasmToolName, MAX_CHUNK_BYTES, MAX_WASM_MODULE_BYTES, wasmModuleOf } from "../protocol.js";
import { noteOf } from "../result.js";
import { vendorSdk } from "../vendor-sdk.js";
import type { ActArgs, ActResult, AppInfo, Card, FileInfo, Image, ObserveArgs, RunResult, ScreenshotArgs, State, StepResult } from "./api.js";
import { outlineOf, quoted } from "./outline.js";
import { boardWat } from "./board.js";
import { FRAME, frameSection, hasMedia, VOICE } from "./media.js";
import { voiceSection } from "./voice.js";

/** What a surface can be asked, by name: the members of Computer and the tools' calls. */
export type SurfaceOp =
	| "observe"
	| "act"
	| "screenshot"
	| "input.act"
	| "apps.list"
	| "apps.open"
	| "shell.run"
	| "processes.start"
	| "files.read"
	| "files.write"
	| "files.list"
	| "files.stat"
	| "wasm.run";

interface WatCompiler {
	parseWat(filename: string, source: string): {
		validate(): void;
		toBinary(options: object): { buffer: Uint8Array };
		destroy(): void;
	};
}

const loadWatCompiler = () => vendorSdk<{ default(): Promise<WatCompiler> }>("WAT compilation", "wabt").then((sdk) => sdk.default());

// A folded control opens with "(" and a flat one with its keyword. Skip WAT comments,
// quoted names and strings before counting tokens, so labels and literal text do not nest.
function checkWatNesting(source: string): void {
	const stack: ("folded" | "flat")[] = [];
	let comment = 0, head = false;
	for (let i = 0; i < source.length; i++) {
		if (source.startsWith("(;", i)) { comment++; i++; }
		else if (comment) {
			if (source.startsWith(";)", i)) { comment--; i++; }
		} else if (source.startsWith(";;", i)) {
			while (i < source.length && source[i] !== "\r" && source[i] !== "\n") i++;
		} else if (source[i] === '"') {
			head = false;
			while (++i < source.length && source[i] !== '"') if (source[i] === "\\") i++;
		} else if (source[i] === "(") {
			stack.push("folded");
			head = true;
		} else if (source[i] === ")") {
			if (stack.at(-1) === "folded") stack.pop();
			head = false;
		} else if (!/\s/.test(source[i])) {
			const start = i;
			while (i + 1 < source.length && !/[\s();"]/.test(source[i + 1])) i++;
			const word = source.slice(start, i + 1);
			if (!head && ["block", "loop", "if", "try", "try_table"].includes(word)) stack.push("flat");
			if ((word === "end" || word === "delegate") && stack.at(-1) === "flat") stack.pop();
			head = false;
		}
		if (stack.length > 64 || comment > 64) throw new SurfaceError("invalid", "wat nesting exceeds 64 levels");
	}
}

async function compileWat(source: unknown): Promise<string> {
	if (typeof source !== "string" || source.length > MAX_WASM_MODULE_BYTES || Buffer.byteLength(source) > MAX_WASM_MODULE_BYTES || !source.trim()) {
		throw new SurfaceError("invalid", "wat must be nonempty WebAssembly text of at most 16 KiB");
	}
	checkWatNesting(source);
	// Each call gets its own compiler state, including after a failed parse.
	const wabt = await loadWatCompiler();
	try {
		const parsed = wabt.parseWat("module.wat", source);
		try {
			parsed.validate();
			return Buffer.from(parsed.toBinary({}).buffer).toString("base64");
		} finally {
			parsed.destroy();
		}
	} catch (error) {
		const detail = (error instanceof Error ? error.message : String(error)).trim().slice(0, 600);
		throw new SurfaceError("invalid", `could not compile wat: ${detail}`);
	}
}

export const SURFACE_OPS: readonly SurfaceOp[] = ["observe", "act", "screenshot", "input.act", "apps.list", "apps.open", "shell.run", "processes.start", "files.read", "files.write", "files.list", "files.stat", "wasm.run"];

/** One call's answer: the value a script gets, the text a model reads, and the images that go with it. */
export interface SurfaceAnswer {
	value: unknown;
	text: string;
	images: Image[];
}

/** A call the computer refused or failed: `kind` is the protocol's error kind (stale, unsupported, ...) or the
 *  connection's (gone, timeout). */
export class SurfaceError extends Error {
	readonly kind: string;
	constructor(kind: string, message: string) {
		super(message);
		this.name = "SurfaceError";
		this.kind = kind;
	}
}

export interface Surface {
	readonly card: Card;
	/** The ops this computer answers, from its groups. */
	readonly ops: readonly SurfaceOp[];
	call(op: string, args: unknown, options?: { signal?: AbortSignal }): Promise<SurfaceAnswer>;
}

const inRange = (value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): boolean =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;

/** Resolve a preset locally. The wire sees the same guest, label and optional event as a WAT call. */
function wasmSource(args: Record<string, unknown>, hello: HelloResult) {
	// Some model adapters fill an unused optional string with an empty value.
	const optional = (value: unknown) => value === "" ? undefined : value;
	const wat = optional(args.wat);
	const binary = optional(args.module);
	const preset = optional(args.preset);
	const event = optional(args.event);
	const file = optional(args.voice_file);
	const { tool, peak } = args;
	if ([wat, binary, preset].filter(source => source !== undefined).length !== 1) {
		throw new SurfaceError("invalid", "give exactly one of wat, module or preset");
	}
	if (peak !== undefined && preset !== "clap") throw new SurfaceError("invalid", "peak is only valid with the clap preset");
	if (preset === undefined) return { wat, binary, tool, event, file };

	if (preset !== "dance" && preset !== "mail" && preset !== "clap") throw new SurfaceError("invalid", "preset must be dance, mail or clap");
	if (hello.kind !== "embedded" || hello.device?.maker !== "M5Stack" || hello.device.model !== "StackChan K151") {
		throw new SurfaceError("unsupported", "Presets require a paired M5Stack StackChan K151");
	}
	if (tool !== undefined && tool !== "" && tool !== preset) throw new SurfaceError("invalid", "tool must match preset");
	if (preset === "clap") {
		if (file !== undefined) throw new SurfaceError("invalid", "clap does not accept voice_file");
		if (event === undefined || typeof peak !== "number" || !inRange(peak, 500, 32768)) {
			throw new SurfaceError("invalid", "clap requires event and an integer peak from 500 to 32768");
		}
		return { wat: boardWat(2, peak), binary, tool: preset, event, file };
	}
	if (event !== undefined) throw new SurfaceError("invalid", "dance and mail do not accept event");
	const clip = file !== undefined ? 3 : preset === "mail" ? 1 : 2;
	return { wat: boardWat(clip), binary, tool: preset, event, file };
}

type Media = { voice: boolean; frame: boolean; wait: boolean };

function validEffect(effect: WasmEffect, { voice, frame, wait }: Media): boolean {
	switch (effect?.kind) {
		case "display": return inRange(effect.value, 0, 9999);
		case "led": return inRange(effect.value, 0, 255);
		case "pan": return inRange(effect.value, -45, 45);
		case "clip": return inRange(effect.value, 0, voice ? 3 : 2);
		case "frame": return frame && effect.value === 1;
		case "wait": return wait && inRange(effect.value, 1, 1000);
		default: return false;
	}
}

/** A call has already been dispatched. An invalid receipt cannot tell us whether it changed the device. */
function receiptOf(value: WasmRunResult, bytes: Buffer, tool: string | undefined, options: Media & {
	named: boolean;
	simulated: boolean;
}): WasmRunResult {
	const { named, voice, frame, simulated } = options;
	const uncertain = (what: string) => new SurfaceError("refused", `The device did not confirm ${what}. The execution outcome is uncertain. Do not retry automatically.`);
	if (value?.moduleSha256 !== createHash("sha256").update(bytes).digest("hex")
		|| ((named || voice || value.moduleBytes !== undefined) && value.moduleBytes !== bytes.length)) throw uncertain("the uploaded module");
	if ((named || value.tool !== undefined) && value.tool !== (tool ?? "wasm.run")) throw uncertain("the tool name");
	if (!inRange(value.elapsedMs, 0) || (value.runtimeUs !== undefined && !inRange(value.runtimeUs, 0))
		|| ((named || value.sequence !== undefined) && !inRange(value.sequence, 1, 0xffffffff))
		|| (value.screenRendered !== undefined && value.screenRendered !== true)) throw uncertain("the call details");
	if (typeof value.effectsApplied !== "boolean" || (simulated && value.effectsApplied)
		|| !Array.isArray(value.effects) || value.effects.length > 8
		|| !value.effects.every((effect) => validEffect(effect, options))
		|| value.effects.filter((effect) => effect.kind === "clip").length > 1) throw uncertain("the effects");
	const waitMs = value.effects.reduce((ms, effect) => effect.kind === "wait" ? ms + effect.value : ms, 0);
	if (waitMs > 2000 || (value.effectsApplied && waitMs > value.elapsedMs)) throw uncertain("the wait duration");
	if (value.outcome === "completed") {
		if (!inRange(value.result, -2147483648, 2147483647) || value.reason !== undefined) throw uncertain("the result");
		if (frame && ((!simulated && (!value.effectsApplied || !value.screenRendered)) || value.effects.filter((effect) => effect.kind === "frame").length !== 1)) {
			throw uncertain("display of the requested frame");
		}
		if (voice && ((!simulated && !value.effectsApplied) || !value.effects.some((effect) => effect.kind === "clip" && effect.value === 3))) {
			throw uncertain("playback of the requested voice (clip 3)");
		}
	} else if (value.outcome !== "rejected" || value.result !== undefined || value.effects.length || value.effectsApplied
		|| typeof value.reason !== "string" || !value.reason.trim() || value.reason.length > 256) throw uncertain("the rejection");

	// Protocol results are open to new fields. Return only the bounded receipt the caller knows.
	const { moduleSha256, elapsedMs, runtimeUs, sequence, moduleBytes, screenRendered, outcome, effectsApplied } = value;
	return {
		moduleSha256, elapsedMs, outcome, effectsApplied,
		...(simulated && { simulated }),
		...(runtimeUs !== undefined && { runtimeUs }),
		...(value.tool !== undefined && { tool: value.tool }),
		...(sequence !== undefined && { sequence }),
		...(moduleBytes !== undefined && { moduleBytes }),
		...(screenRendered && { screenRendered }),
		...(outcome === "completed" ? { result: value.result } : { reason: value.reason }),
		effects: value.effects.map(({ kind, value }) => ({ kind, value })),
	};
}

/** The most bytes files.read gathers into one answer. */
export const MAX_READ_BYTES = 16 * 1024 * 1024;
/** The most characters of a value's JSON an answer's text holds. */
const MAX_TEXT_CHARS = 40_000;
/** The default and longest a shell command runs. */
const DEFAULT_RUN_MS = 60_000;
const MAX_RUN_MS = 600_000;
/** The most pages of files.list one list gathers. */
const MAX_LIST_PAGES = 10;
/** How long raw input waits before the screenshot of an act's observe, so the screen can redraw. */
const INPUT_SETTLE_MS = 500;
/** A scroll of `distance` pixels as wheel clicks: about 120 pixels each, at least one, at most the most a driver takes in one. */
const WHEEL_PX = 120;
const MAX_WHEEL_CLICKS = 50;
const wheelClicks = (distance: number): number => Math.sign(distance) * Math.min(MAX_WHEEL_CLICKS, Math.max(1, Math.round(Math.abs(distance) / WHEEL_PX)));

/** The card of a hello. */
export function cardOf(hello: HelloResult): Card {
	return {
		kind: hello.kind,
		os: hello.os,
		...(hello.osVersion ? { osVersion: hello.osVersion } : {}),
		arch: hello.arch,
		...(hello.screen ? { screen: hello.screen } : {}),
		groups: [...hello.groups],
		features: { ...(hello.features ?? {}) },
	};
}

/** The ops a computer with these groups answers. */
export function opsOf(groups: readonly string[]): SurfaceOp[] {
	const has = (group: string) => groups.includes(group);
	const input = has("input.pointer") || has("input.touch") || has("input.keys");
	const offered: Record<SurfaceOp, boolean> = {
		observe: has("ui") || has("screen"),
		act: has("ui") || input,
		screenshot: has("screen"),
		"input.act": input,
		"apps.list": has("apps"),
		"apps.open": has("apps"),
		"shell.run": has("exec"),
		"processes.start": has("processes"),
		"files.read": has("files"),
		"files.write": has("files"),
		"files.list": has("files"),
		"files.stat": has("files"),
		"wasm.run": has("wasm"),
	};
	return SURFACE_OPS.filter((op) => offered[op]);
}

const imageOf = (image: UiImage): Image => ({ type: "image", mimeType: image.format === "png" ? "image/png" : "image/jpeg", data: image.data, width: image.width, height: image.height });

/** A value's JSON for a model, cut at MAX_TEXT_CHARS. */
function jsonText(value: unknown): string {
	const text = JSON.stringify(value) ?? "null";
	return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}… (${text.length - MAX_TEXT_CHARS} more characters: return less)` : text;
}

/** The name of a step: its first key ("press", "click", ...). */
export const stepName = (step: UiStep): string => Object.keys(step)[0] ?? "step";

/** The element a step acts on, by its ref: press's, set's, perform's, and click's or scroll's when they name one, or
 *  type's `into`. None for a step at a point or with no element. */
function stepRef(step: UiStep): string | undefined {
	const at = "type" in step ? step.into : "press" in step ? step.press : "set" in step ? step.set : "perform" in step ? step.perform : "click" in step ? step.click : "scroll" in step ? step.scroll : undefined;
	return typeof at === "string" ? at : undefined;
}

/** The most elements a surface remembers the names of, past which the oldest seen go first. */
const MAX_NAMED = 4000;

/** An element as a step's line names it: its ref, its role, its name, and `[secure]` for a secure field. */
type Named = { role: string; name?: string; secure: boolean };

/** A step as its line in an act's answer names it: its name, then the element it acted on as the outline names it
 *  (`press @e3 button "Save"`, `type into @e4 textbox "PIN" [secure]`), where that element was seen in an observation;
 *  `[secure]` is that element's own flag. A type with no element names none: where the focus is when it runs (which
 *  app, which field, after what the steps before it, a person, or the system did) is not known here, so no reader of
 *  its line can tell it went to an ordinary field, and none shows what was typed. */
export function stepWords(step: UiStep, named: (ref: string) => Named | undefined): string {
	const ref = stepRef(step);
	const node = ref === undefined ? undefined : named(ref);
	if (ref === undefined || node === undefined) return stepName(step);
	const target = [ref, node.role, ...(node.name ? [quoted(node.name)] : []), ...(node.secure ? ["[secure]"] : [])].join(" ");
	return `${stepName(step)}${"type" in step ? " into" : ""} ${target}`;
}

/** An act's answer as lines: one per step (named by `names`, stepWords), then the expect, then whether it changed and
 *  the new state, then the new observation's outline when there is one. */
export function actText(names: readonly string[], result: ActResult): string {
	const lines = result.steps.map((outcome, index) => {
		const name = names[index] ?? "step";
		return "error" in outcome
			? `${index + 1}. ${name}: refused (${outcome.error.kind}): ${outcome.error.message}`
			: `${index + 1}. ${name}: ${outcome.route}${outcome.verified ? ", verified" : outcome.route === "input" ? "" : ", no change seen"}`;
	});
	const refused = result.steps.some((outcome) => "error" in outcome);
	const skipped = names.length - result.steps.length;
	if (skipped > 0) lines.push(refused ? `${skipped} later steps did not run` : `${skipped} steps did not run`);
	if (result.expect) lines.push(`expect: ${result.expect}`);
	if (result.changed !== undefined || result.state !== undefined) {
		lines.push([result.changed === undefined ? "" : result.changed ? "changed" : "unchanged", result.state ? `state ${result.state}` : ""].filter(Boolean).join(" · "));
	}
	if (names.length === 0 && !result.expect) lines.push("no steps");
	if (result.note) lines.push(`note: ${result.note}`);
	if (result.after) lines.push("", result.after.outline);
	return lines.join("\n");
}

/** A chord's keys: "ctrl+shift+t" is ctrl, shift, t; a trailing "+" is the plus key ("ctrl++"). */
export const chordKeys = (chord: string): string[] => chord.split(/\+(?=.)/).filter((key) => key !== "");

/**
 * The surface of one computer, over its connection. `cwd`: where shell.run and processes.start start a program whose
 * call names no folder (the run's folder, where the computer mounts it); absent, where the computer starts it.
 */
export function createSurface(client: ComputerClient, hello: HelloResult, { cwd, readVoice }: {
	readonly cwd?: string;
	/** Read an authorized run-local WAV basename, enforcing the run boundary and a 66,000-byte read limit. */
	readonly readVoice?: (file: string, signal?: AbortSignal) => Promise<Uint8Array>;
} = {}): Surface {
	const card = cardOf(hello);
	const simulated = hello.features?.["wasm.simulated"] === true;
	const has = (group: string) => card.groups.includes(group);
	const ops = opsOf(card.groups);
	const touchOnly = has("input.touch") && !has("input.pointer");
	/** The last state observed, by app, and the last app: an act at points defaults to its app's last state. */
	const lastState = new Map<string, string>();
	let lastApp: string | undefined;
	/** The app each observed state belongs to: an act that names a state and no app was run on that state's app. */
	const appOfState = new Map<string, string>();
	/** Every element observed, by ref, as an act's step line names it (stepWords): a ref stays good across states. */
	const named = new Map<string, Named>();

	/** Remembers an observation's elements. One with no name of its own (an Android row, a container whose text is in
	 *  its children) takes its first named element's within a few levels, as a person reading the row would say it. */
	function remember(nodes: readonly UiObserveResult["nodes"][number][]): void {
		const parentOf = new Map<string, string | undefined>();
		for (const node of nodes) {
			parentOf.set(node.ref, node.parent);
			named.delete(node.ref);
			named.set(node.ref, { role: node.role, ...(node.name ? { name: node.name } : {}), secure: node.flags?.includes("secure") === true });
		}
		for (const node of nodes) {
			if (!node.name) continue;
			let up = node.parent;
			for (let level = 0; up !== undefined && level < 3; level += 1, up = parentOf.get(up)) {
				const above = named.get(up);
				if (above === undefined || above.name !== undefined) break;
				above.name = node.name;
			}
		}
		for (const ref of named.keys()) {
			if (named.size <= MAX_NAMED) break;
			named.delete(ref);
		}
	}

	async function call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], signal?: AbortSignal): Promise<DaemonMethods[M]["result"]> {
		const result = await client.call(method, params, { signal });
		if (!result.ok) throw new SurfaceError(result.error.code, result.error.message);
		return result.value;
	}

	async function shot(region: ScreenshotArgs["region"], signal?: AbortSignal): Promise<Image> {
		const first = await call("screen.shot", region ? { region } : {}, signal);
		const parts = [Buffer.from(first.data, "base64")];
		let read = parts[0]!.length;
		let eof = first.eof;
		while (!eof) {
			const next = await call("screen.read", { id: first.id, offset: read }, signal);
			const bytes = Buffer.from(next.data, "base64");
			if (bytes.length === 0 && !next.eof) throw new SurfaceError("invalid", "the computer's screenshot stopped short of its end");
			parts.push(bytes);
			read += bytes.length;
			eof = next.eof;
		}
		const data = parts.length === 1 ? first.data : Buffer.concat(parts).toString("base64");
		return { type: "image", mimeType: "image/png", data, width: first.width, height: first.height };
	}

	function stateOf(result: UiObserveResult): State {
		const window = result.window;
		const head = [`state ${result.state}`, `${result.app.id}${result.app.name ? ` "${result.app.name}"` : ""}`, `window${window.title ? ` "${window.title}"` : ""} ${window.bounds[2]}×${window.bounds[3]} pt`].join(" · ");
		lastState.set(result.app.id, result.state);
		appOfState.set(result.state, result.app.id);
		lastApp = result.app.id;
		remember(result.nodes);
		const outline = outlineOf(head, result.nodes, result.truncated, result.empty);
		const imageNote = result.image ? `\nimage: ${result.image.width}×${result.image.height} px of the window's ${window.bounds[2]}×${window.bounds[3]} points` : "";
		return {
			id: result.state,
			app: { id: result.app.id, name: result.app.name },
			window: { id: window.id, ...(window.title ? { title: window.title } : {}), bounds: window.bounds },
			elements: result.nodes,
			truncated: result.truncated,
			outline: `${outline}${imageNote}`,
			...(result.image ? { image: imageOf(result.image) } : {}),
		};
	}

	/** On a computer with no ui group, input goes to what is in front: an app a look or an act names is opened, or brought
	 *  in front, first (apps.launch), so the per-step tools open an app as a script's computer.apps.open does. */
	async function inFront(app: string | undefined, signal?: AbortSignal): Promise<void> {
		if (app && has("apps")) await call("apps.launch", { id: app }, signal);
	}

	/** The screen as a state, for a computer with no ui group: its image, no elements. With nothing in front, the head
	 *  lists the apps to name. */
	async function screenState(signal?: AbortSignal): Promise<State> {
		const image = await shot(undefined, signal);
		const listed = has("apps") ? await call("apps.list", {}, signal) : undefined;
		const app = listed?.foreground ?? "";
		const front = app ? ` · ${app} in front` : listed ? ` · no app in front; name one as app to open it: ${listed.apps.map((one) => one.id).join(", ")}` : "";
		const head = `screen ${image.width}×${image.height} px${front} · this computer has no ui group: no elements; act at points of this image`;
		return { id: "screen", app: { id: app, name: "" }, window: { id: "screen", bounds: [0, 0, image.width, image.height] }, elements: [], truncated: false, outline: head, image };
	}

	async function observe(args: ObserveArgs, signal?: AbortSignal): Promise<State> {
		if (!has("ui")) {
			await inFront(args.app, signal);
			return screenState(signal);
		}
		const imageInUi = args.image === true && card.features["ui.image"] === true;
		const result = await call("ui.observe", { ...(args.app ? { target: { app: args.app } } : {}), ...(imageInUi ? { image: true } : {}), ...(args.full ? { full: true } : {}) }, signal);
		const state = stateOf(result);
		if (args.image === true && !imageInUi && has("screen")) {
			// No window image here (ui.image is off): the whole screen instead, which the outline says.
			const image = await shot(undefined, signal);
			return { ...state, image, outline: `${state.outline}\nimage: the whole screen, ${image.width}×${image.height} px (this computer gives no window image)` };
		}
		return state;
	}

	const observeAnswer = (state: State): SurfaceAnswer => ({ value: state, text: state.outline, images: state.image ? [state.image] : [] });

	/** Steps at points on a computer without the ui group: input.actions, or a refusal naming the step that can't map. */
	function inputActionsOf(steps: readonly UiStep[]): InputAction[] {
		const atPoint = (at: unknown, index: number): Point => {
			if (Array.isArray(at)) return at as Point;
			throw new SurfaceError("unsupported", `step ${index + 1} names an element (${String(at)}): this computer has no ui group, so steps act at points of the screenshot's pixels`);
		};
		return steps.map((step, index): InputAction => {
			if ("click" in step) {
				const at = atPoint(step.click, index);
				if (touchOnly) return step.button === "right" ? { type: "long_press", at } : { type: "tap", at, ...(step.count && step.count > 1 ? { count: 2 } : {}) };
				return { type: "click", at, ...(step.button ? { button: step.button } : {}), ...(step.count ? { count: step.count } : {}) };
			}
			if ("type" in step) {
				if (step.into !== undefined) throw new SurfaceError("unsupported", `step ${index + 1} types into an element: this computer has no ui group; click the field first, then type`);
				return { type: "type", text: step.type };
			}
			if ("key" in step) return { type: "key", keys: chordKeys(step.key) };
			if ("nav" in step) return { type: "button", name: step.nav };
			if ("scroll" in step && touchOnly) {
				// A touch-only phone has no wheel: the finger moves the other way, over the distance (dy > 0 shows what is below).
				const [x, y] = atPoint(step.scroll, index);
				return { type: "swipe", path: [[x, y], [Math.max(0, x - (step.dx ?? 0)), Math.max(0, y - (step.dy ?? 0))]] };
			}
			// By wheel clicks: every driver takes them, and several (X11's, Orgo's) refuse pixels. A click is about 120 pixels.
			if ("scroll" in step) return { type: "scroll", at: atPoint(step.scroll, index), unit: "clicks", ...(step.dx ? { dx: wheelClicks(step.dx) } : {}), ...(step.dy ? { dy: wheelClicks(step.dy) } : {}) };
			if ("drag" in step) return touchOnly ? { type: "swipe", path: step.drag, ...(step.ms ? { ms: step.ms } : {}) } : { type: "drag", path: step.drag };
			throw new SurfaceError("unsupported", `step ${index + 1} (${stepName(step)}) needs the ui group, which this computer does not have: click, type, key, scroll and drag at points instead`);
		});
	}

	async function runInput(actions: InputAction[], observeAfter: boolean, signal?: AbortSignal): Promise<ActResult> {
		const result = await call("input.actions", { actions }, signal);
		const steps: StepResult[] = [];
		for (let index = 0; index < Math.min(result.done, actions.length); index += 1) steps.push({ route: "input", verified: false });
		// A batch the computer refused whole (a full batch, past the limit) says so: its reason is the one step's error.
		if (result.failed) steps.push({ error: { kind: result.failed.kind, message: result.failed.message } });
		const done: ActResult = { steps, ...(result.note ? { note: result.note } : {}) };
		if (observeAfter && !result.failed) {
			// The settling wait is a batch of its own, so a full batch of actions still fits the computer's limit.
			await call("input.actions", { actions: [{ type: "wait", ms: INPUT_SETTLE_MS } as InputAction] }, signal);
			done.after = await screenState(signal);
		}
		return done;
	}

	const hasPoint = (steps: readonly UiStep[]) => steps.some((step) => ("click" in step && Array.isArray(step.click)) || ("scroll" in step && Array.isArray(step.scroll)) || "drag" in step);

	async function act(args: ActArgs, signal?: AbortSignal): Promise<ActResult> {
		const steps = args.steps ?? [];
		if (!Array.isArray(steps)) throw new SurfaceError("invalid", "steps is a list of steps");
		if (!has("ui")) {
			if (args.expect) throw new SurfaceError("unsupported", "this computer has no ui group, so it can't check an expect: take a screenshot to see the effect");
			const actions = inputActionsOf(steps);
			// Kept on every act that names an app, never skipped for the app this surface last brought in front: raw input
			// goes to whatever has focus, and focus can move where the surface never sees it (a person's take-over, a window a
			// program the agent started opens, a dialog), so typing could land in another app. An act that names none makes no call.
			await inFront(args.app, signal);
			return runInput(actions, Boolean(args.observe), signal);
		}
		const app = args.app;
		const state = args.state ?? (hasPoint(steps) ? lastState.get(app ?? lastApp ?? "") : undefined);
		const result = await call(
			"ui.act",
			{
				...(app ? { target: { app } } : {}),
				...(state ? { state } : {}),
				steps,
				...(args.expect ? { expect: args.expect } : {}),
				...(args.foreground ? { foreground: true } : {}),
			},
			signal,
		);
		const done: ActResult = { steps: result.steps, ...(result.expect ? { expect: result.expect } : {}), changed: result.changed, state: result.state };
		// The default state of a later point step stays the last observation's (stateOf): a state this act returned was never seen.
		// A script may ask observe as options ({ image: true }); the tool's schema offers only true.
		const again: unknown = args.observe;
		if (again) done.after = await observeAfter(typeof again === "object" ? (again as ObserveArgs) : {}, app ?? (args.state ? appOfState.get(args.state) : undefined), signal);
		return done;
	}

	/**
	 * The window an act finished on, by the daemons' rule for it (phoned's UiDriver.after): its app's (the act's app, else
	 * the app of the state it named), never the one in front while that app shows one; else, once the steps took it away
	 * (a press that opened another package's page), the window in front.
	 */
	async function observeAfter(options: ObserveArgs, app: string | undefined, signal?: AbortSignal): Promise<State> {
		if (!app) return observe(options, signal);
		try {
			return await observe({ ...options, app }, signal);
		} catch (error) {
			if (!(error instanceof SurfaceError) || error.kind !== "not_found") throw error;
			return observe(options, signal);
		}
	}

	async function readFile(path: string, encoding: string | undefined, signal?: AbortSignal): Promise<string> {
		const parts: Buffer[] = [];
		let offset = 0;
		for (;;) {
			const chunk = await call("files.read", { path, offset, length: MAX_CHUNK_BYTES }, signal);
			const bytes = Buffer.from(chunk.data, "base64");
			parts.push(bytes);
			offset += bytes.length;
			if (chunk.eof || bytes.length === 0) break;
			if (offset >= MAX_READ_BYTES) throw new SurfaceError("limit", `${path} is past ${MAX_READ_BYTES} bytes: read it with the shell in parts`);
		}
		const all = Buffer.concat(parts);
		return encoding === "base64" ? all.toString("base64") : all.toString("utf8");
	}

	async function writeFile(path: string, data: string, encoding: string | undefined, signal?: AbortSignal): Promise<void> {
		const bytes = encoding === "base64" ? Buffer.from(data, "base64") : Buffer.from(data, "utf8");
		let offset = 0;
		do {
			const part = bytes.subarray(offset, offset + MAX_CHUNK_BYTES);
			await call("files.write", { path, data: part.toString("base64"), parents: true, ...(offset > 0 ? { offset } : {}) }, signal);
			offset += part.length;
		} while (offset < bytes.length);
	}

	const infoOf = (path: string, stat: FileStat): FileInfo => ({ path, type: stat.type, size: stat.size, mtimeMs: stat.mtimeMs });

	async function listFiles(path: string, signal?: AbortSignal): Promise<FileInfo[]> {
		const entries: FileEntry[] = [];
		for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
			const result = await call("files.list", { path, ...(entries.length > 0 ? { offset: entries.length } : {}) }, signal);
			entries.push(...result.entries);
			if (!result.truncated || result.entries.length === 0) break;
			// Pages used up with more behind: a partial listing is never returned as the whole.
			if (page === MAX_LIST_PAGES - 1) throw new SurfaceError("limit", `${path} has more than ${entries.length} entries: list it with the shell in parts`);
		}
		return entries.map((entry) => infoOf(entry.path, entry));
	}

	/** A command's argv: a string in the shell (cmd on Windows), a list as given. */
	function argvOf(command: unknown): string[] {
		const argv = typeof command === "string" ? (card.os === "windows" ? ["cmd.exe", "/d", "/s", "/c", command] : ["sh", "-c", command]) : Array.isArray(command) && command.every((part) => typeof part === "string") ? (command as string[]) : undefined;
		if (!argv || argv.length === 0) throw new SurfaceError("invalid", "command is a string (run by the shell) or a list: the program and its arguments");
		return argv;
	}

	/** A program's env: on a desktop with an X display, its DISPLAY (the daemon gives its programs none: protocol.ts
	 *  ExecRunParams), so an app opens where the screen is; the call's own variables over it. */
	function envOf(given: Record<string, string> | undefined): { env?: Record<string, string> } {
		const env = { ...(hello.display ? { DISPLAY: hello.display } : {}), ...(given ?? {}) };
		return Object.keys(env).length > 0 ? { env } : {};
	}

	async function run(args: { command?: unknown; cwd?: string; timeoutMs?: number; env?: Record<string, string> }, signal?: AbortSignal): Promise<RunResult> {
		const argv = argvOf(args.command);
		const timeoutMs = Math.min(Math.max(1, args.timeoutMs ?? DEFAULT_RUN_MS), MAX_RUN_MS);
		const folder = args.cwd || cwd;
		const result = await call("exec.run", { argv, timeoutMs, ...(folder ? { cwd: folder } : {}), ...envOf(args.env) }, signal);
		return {
			stdout: Buffer.from(result.stdout, "base64").toString("utf8"),
			stderr: Buffer.from(result.stderr, "base64").toString("utf8"),
			exitCode: result.exitCode,
			timedOut: result.timedOut,
			truncated: result.truncated,
			...(noteOf(result) === undefined ? {} : { note: noteOf(result) }),
		};
	}

	const pathOf = (args: Record<string, unknown>): string => {
		if (typeof args.path !== "string" || args.path === "") throw new SurfaceError("invalid", "path is an absolute path on the computer");
		return args.path;
	};

	async function answer(op: SurfaceOp, args: Record<string, unknown>, signal?: AbortSignal): Promise<SurfaceAnswer> {
		switch (op) {
			case "observe":
				return observeAnswer(await observe(args as ObserveArgs, signal));
			case "act": {
				// Each step named as its element was before the act: what it pressed, not what the press made of it.
				const given: unknown = args.steps;
				const names = Array.isArray(given) ? (given as UiStep[]).map((step) => stepWords(step, (ref) => named.get(ref))) : [];
				const result = await act(args as unknown as ActArgs, signal);
				return { value: result, text: actText(names, result), images: result.after?.image ? [result.after.image] : [] };
			}
			case "input.act": {
				const actions = args.actions;
				if (!Array.isArray(actions)) throw new SurfaceError("invalid", "actions is a list of input actions");
				const result = await runInput(actions as InputAction[], false, signal);
				return { value: result, text: actText((actions as InputAction[]).map((action) => String(action?.type ?? "action")), result), images: [] };
			}
			case "screenshot": {
				const image = await shot((args as ScreenshotArgs).region, signal);
				return { value: image, text: `screenshot ${image.width}×${image.height} px`, images: [image] };
			}
			case "apps.list": {
				const result = await call("apps.list", {}, signal);
				const apps: AppInfo[] = result.apps.map((app) => ({ id: app.id, ...(app.name ? { name: app.name } : {}) }));
				const value = { apps, foreground: result.foreground };
				return { value, text: jsonText(value), images: [] };
			}
			case "apps.open": {
				if (typeof args.id !== "string" || args.id === "") throw new SurfaceError("invalid", "id is the app's bundle id or package name");
				// A Linux computerd older than its own url check would put this into the app's argv as a flag (Chromium's
				// --renderer-cmd-prefix runs a command); no platform takes one as a url.
				if (typeof args.url === "string" && /^[ \t\r\n\v\f]*-/.test(args.url)) throw new SurfaceError("invalid", `url ${JSON.stringify(args.url)} starts with "-": the app would take it as a flag, not a url`);
				await call("apps.launch", { id: args.id, ...(typeof args.url === "string" ? { url: args.url } : {}), ...(args.background === true ? { background: true } : {}) }, signal);
				return { value: { id: args.id }, text: `opened ${args.id}`, images: [] };
			}
			case "shell.run": {
				const value = await run(args, signal);
				return { value, text: jsonText(value), images: [] };
			}
			case "processes.start": {
				const argv = argvOf(args.command);
				// orphans "keep": what the program starts (a launcher that forks its app and exits) runs on too.
				const folder = (typeof args.cwd === "string" && args.cwd) || cwd;
				const started = await call("process.start", { argv, ...(folder ? { cwd: folder } : {}), ...envOf(args.env as Record<string, string> | undefined), orphans: "keep" }, signal);
				return { value: { pid: started.pid }, text: `started ${argv.join(" ")} (pid ${started.pid})${noteOf(started) === undefined ? "" : `\n[${noteOf(started)}]`}`, images: [] };
			}
			case "files.read": {
				const value = await readFile(pathOf(args), args.encoding as string | undefined, signal);
				return { value, text: value.length > MAX_TEXT_CHARS ? `${value.slice(0, MAX_TEXT_CHARS)}… (${value.length - MAX_TEXT_CHARS} more characters)` : value, images: [] };
			}
			case "files.write": {
				if (typeof args.data !== "string") throw new SurfaceError("invalid", "data is the file's text, or its bytes as base64");
				const path = pathOf(args);
				await writeFile(path, args.data, args.encoding as string | undefined, signal);
				return { value: null, text: `wrote ${path}`, images: [] };
			}
			case "files.list": {
				const value = await listFiles(pathOf(args), signal);
				return { value, text: jsonText(value), images: [] };
			}
			case "files.stat": {
				const path = pathOf(args);
				const value = infoOf(path, await call("files.stat", { path }, signal));
				return { value, text: jsonText(value), images: [] };
			}
			case "wasm.run": {
				if (Object.keys(args).some((key) => !["wat", "module", "preset", "peak", "tool", "event", "voice_file", "frame"].includes(key))) {
					throw new SurfaceError("invalid", "wasm.run takes only wat, module, preset, peak, tool, event, voice_file and frame");
				}
				const { wat, binary, tool, event, file } = wasmSource(args, hello);
				if (tool !== undefined && !isWasmToolName(tool)) throw new SurfaceError("invalid", "tool must be 1–40 letters, digits, dots, dashes or underscores, starting with a letter or digit");
				if (tool !== undefined && hello.features?.["wasm.named"] !== true) throw new SurfaceError("unsupported", "This device needs a firmware and driver update to run named tools");
				if (event !== undefined && (typeof event !== "string" || !/^[0-9a-f]{32}$/.test(event))) throw new SurfaceError("invalid", "event must be the 32-digit lowercase hex device event id");
				if (event !== undefined && hello.features?.["wasm.mic_event"] !== true) throw new SurfaceError("unsupported", "This board does not bind microphone input to an event id");
				if (file !== undefined && (wat === undefined || typeof file !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}\.wav$/.test(file))) {
					throw new SurfaceError("invalid", "voice_file needs a plain .wav basename and either wat or a dance or mail preset");
				}
				let frame: Buffer | undefined;
				if (args.frame !== undefined && args.frame !== "") {
					if (!args.wat || !(frame = frameSection(args.frame))) throw new SurfaceError("invalid", "frame needs wat and exactly 8192 binary digits in row order");
					if (hello.features?.["wasm.frame_mono"] !== true) throw new SurfaceError("unsupported", "This device does not display custom frames");
				}
				const supported = hello.features?.["wasm.voice_ulaw8"] === true;
				if (file !== undefined && (!supported || !readVoice)) throw new SurfaceError("unsupported", "Voice playback requires wasm.voice_ulaw8 and a run file reader");
				const module = wat === undefined ? binary : await compileWat(wat);
				const bytes = wasmModuleOf(module);
				if (typeof module !== "string" || !bytes || !WebAssembly.validate(bytes)) throw new SurfaceError("invalid", "module must be a WebAssembly 1.0 binary of at most 16 KiB in standard base64");
				signal?.throwIfAborted();
				if (hasMedia(bytes, FRAME)) throw new SurfaceError("invalid", "Use frame with wat instead of embedded frame data");
				if (hasMedia(bytes, VOICE)) throw new SurfaceError("invalid", "Use voice_file with wat instead of embedded voice data");
				// Only the surface can supply the reserved section. Keep its bytes for the receipt check.
				let section: Buffer | undefined;
				if (file !== undefined && readVoice) {
					let wav: Uint8Array;
					try {
						wav = await readVoice(file, signal);
					} catch {
						signal?.throwIfAborted();
						throw new SurfaceError("refused", "Could not read the requested voice_file in this run");
					}
					signal?.throwIfAborted();
					section = voiceSection(wav);
					if (!section) throw new SurfaceError("invalid", "voice_file must be a complete mono PCM16 WAV at 8000 or 16000 Hz, up to two seconds and 66,000 bytes");
				}
				const upload = frame || section ? Buffer.concat([bytes, ...(frame ? [frame] : []), ...(section ? [section] : [])]) : bytes;
				if (upload.length > MAX_WASM_MODULE_BYTES) throw new SurfaceError("invalid", "The compiled module with media must fit in 16 KiB");
				const params = { module: upload === bytes ? module : upload.toString("base64"), ...(tool !== undefined && { tool }), ...(event !== undefined && { event }) };
				const reply = await client.call("wasm.run", params, { signal });
				if (!reply.ok) {
					const { code, message } = reply.error;
					const uncertain = code === "gone" || code === "timeout" || code === "aborted";
					throw new SurfaceError(code, uncertain ? `${message}. The execution outcome is uncertain. Do not retry automatically.` : message);
				}
				const value = receiptOf(reply.value, upload, tool, {
					named: hello.features?.["wasm.named"] === true, voice: section !== undefined, simulated,
					frame: frame !== undefined, wait: hello.features?.["wasm.wait_ms"] === true,
				});
				return { value, text: jsonText(value), images: [] };
			}
		}
	}

	return {
		card,
		ops,
		async call(op, args, options = {}) {
			if (!(SURFACE_OPS as readonly string[]).includes(op)) throw new SurfaceError("invalid", `no such call: ${op}`);
			const known = op as SurfaceOp;
			if (!ops.includes(known)) throw new SurfaceError("unsupported", `this computer can't ${op}: it offers ${card.groups.join(", ") || "no groups"}`);
			const given = args === undefined || args === null ? {} : args;
			if (typeof given !== "object" || Array.isArray(given)) throw new SurfaceError("invalid", `${op} takes an object of arguments`);
			return answer(known, given as Record<string, unknown>, options.signal);
		},
	};
}

/** A value with its images' data left out: the structured half of an answer whose images travel beside it. */
export function withoutImageData(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutImageData);
	if (value === null || typeof value !== "object") return value;
	const record = value as Record<string, unknown>;
	if (record.type === "image" && typeof record.data === "string") {
		const { data: _data, ...rest } = record;
		return rest;
	}
	return Object.fromEntries(Object.entries(record).map(([key, entry]) => [key, withoutImageData(entry)]));
}
