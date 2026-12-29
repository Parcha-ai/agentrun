// The computer protocol as the bench sees it: JSON-RPC methods by name, answered with a value or an error of a kind.
// The bench reads the wire, never a provider: a task's setup, its checks and the agent's steps are all method calls, so a
// task runs on any computer whose hello declares what it needs (spec/computer/kinds.md). The shapes here are the few
// fields the bench reads; the protocol's own types (packages/computer/src/protocol.ts) are the authority.

import { createHash } from "node:crypto";

/** A JSON value. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** An error kind from the wire (`data.kind`), or the client's own (`gone`, `refused`, ...). */
export interface WireError {
	code: string;
	message: string;
}

export type WireResult<T = unknown> = { ok: true; value: T } | { ok: false; error: WireError };

/** Anything that answers a computer's methods: a protocol client, a recording tap over one, or the fake world. */
export interface Wire {
	call(method: string, params: JsonObject, options?: { signal?: AbortSignal }): Promise<WireResult>;
}

/** What `hello` answers, as far as the bench reads it. */
export interface Hello {
	protocol: string;
	version: string;
	os: string;
	osVersion?: string;
	kind: string;
	arch: string;
	groups: string[];
	screen?: { width: number; height: number; scale: number };
	features?: Record<string, unknown>;
	display?: string;
	/** The machine: "Apple", "MacBook Pro"; "Google", "Pixel 9". */
	device?: { maker: string; model: string };
}

/** Every method of the computer protocol (packages/computer's DAEMON_METHODS; a test holds the two equal). The wire's
 *  processes group is `process.*`: `processes.start` is code mode's name for process.start, not a wire method. */
export const PROTOCOL_METHODS: ReadonlySet<string> = new Set([
	"hello",
	"ping",
	"exec.run",
	"wasm.run",
	"files.read",
	"files.write",
	"files.stat",
	"files.list",
	"files.mkdir",
	"files.move",
	"files.remove",
	"tar.pull.begin",
	"tar.pull.read",
	"tar.pull.end",
	"tar.push.begin",
	"tar.push.write",
	"tar.push.end",
	"process.start",
	"process.read",
	"process.write",
	"process.signal",
	"process.resize",
	"process.list",
	"process.wait",
	"screen.shot",
	"screen.read",
	"screen.watch",
	"input.actions",
	"apps.list",
	"apps.install",
	"apps.launch",
	"apps.terminate",
	"ui.observe",
	"ui.act",
	"deadline.extend",
	"mount.sync",
]);

/** The group a method belongs to, so a task's setup and checks say what they need without a list written by hand. */
export function groupOf(method: string): string | undefined {
	if (method === "hello" || method === "ping" || method === "deadline.extend" || method === "mount.sync") return undefined;
	if (method === "exec.run") return "exec";
	if (method === "wasm.run") return "wasm";
	if (method.startsWith("files.") || method.startsWith("tar.")) return "files";
	if (method.startsWith("process.")) return "processes";
	if (method.startsWith("screen.")) return "screen";
	if (method === "apps.install") return "apps.install";
	if (method.startsWith("apps.")) return "apps";
	if (method.startsWith("ui.")) return "ui";
	// input.actions needs one of the input groups, by the actions it carries: the computer refuses an action whose group
	// it does not declare, in words, so the bench does not guess which.
	if (method === "input.actions") return "input";
	return undefined;
}

/** Whether `groups` (a hello's) has `group`, as groupOf names it: "input" is any of the input groups. */
export function hasGroup(groups: readonly string[], group: string): boolean {
	if (group === "input") return groups.some((one) => one.startsWith("input."));
	return groups.includes(group);
}

/** Whether `groups` (a hello's) offers what a method needs. */
export function offers(groups: readonly string[], method: string): boolean {
	const group = groupOf(method);
	return group === undefined || hasGroup(groups, group);
}

/** Base64 to text, for exec.run's stdout and stderr. */
export const fromBase64 = (data: unknown): string => (typeof data === "string" ? Buffer.from(data, "base64").toString("utf8") : "");

/** The bench can proceed only after the device confirms this upload and a completed i32 result. */
export function completedWasm(params: JsonObject, value: unknown, features?: Hello["features"]): boolean {
	if (typeof params.module !== "string" || !value || typeof value !== "object") return false;
	const bytes = Buffer.from(params.module, "base64");
	const r = value as JsonObject;
	const named = features?.["wasm.named"] === true || params.tool !== undefined;
	const integer = (n: Json, min = 0, max = Number.MAX_SAFE_INTEGER) => typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max;
	return bytes.length <= 16 * 1024 && bytes.toString("base64") === params.module
		&& bytes.subarray(0, 8).equals(Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]))
		&& r.moduleSha256 === createHash("sha256").update(bytes).digest("hex")
		&& ((!named && r.moduleBytes === undefined) || r.moduleBytes === bytes.length)
		&& ((!named && r.tool === undefined) || r.tool === (params.tool ?? "wasm.run"))
		&& ((!named && r.sequence === undefined) || integer(r.sequence, 1, 0xffffffff))
		&& integer(r.elapsedMs) && (r.runtimeUs === undefined || integer(r.runtimeUs))
		&& (r.screenRendered === undefined || r.screenRendered === true)
		&& r.outcome === "completed" && integer(r.result, -2147483648, 2147483647) && r.reason === undefined
		&& typeof r.effectsApplied === "boolean" && !(features?.["wasm.simulated"] === true && r.effectsApplied)
		&& Array.isArray(r.effects) && r.effects.length <= 8 && r.effects.every((effect) =>
			effect && typeof effect === "object" && !Array.isArray(effect) && typeof effect.kind === "string" && Number.isSafeInteger(effect.value));
}
