import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSurface } from "../dist/surface/index.js";

const hello = {
	protocol: "0.3", version: "0.3.0", os: "esp-idf", kind: "embedded", arch: "xtensa", groups: ["wasm"],
	device: { maker: "M5Stack", model: "StackChan K151" },
	features: { "wasm.named": true, "wasm.mic_event": true, "wasm.voice_ulaw8": true, "wasm.simulated": true },
};
const event = "0123456789abcdef".repeat(2);
const effects = (clip) => [
	{ kind: "led", value: 255 },
	...[-45, 45, -45, 45, 0].map(value => ({ kind: "pan", value })),
	{ kind: "clip", value: clip },
];

// Exercise the uploaded bytes. The board exposes a peak only for the live event id.
function board({ device = hello, peak = 0, readVoice } = {}) {
	const calls = [];
	const surface = createSurface({
		async call(method, params) {
			calls.push([method, params]);
			const bytes = Buffer.from(params.module, "base64");
			const staged = [];
			const guest = new WebAssembly.Instance(new WebAssembly.Module(bytes), { board: {
				emit(kind, value) { staged.push({ kind: ["display", "led", "pan", "clip"][kind], value }); },
				mic_peak() { return params.event === event ? peak : 0; },
			} });
			return { ok: true, value: {
				moduleSha256: createHash("sha256").update(bytes).digest("hex"), moduleBytes: bytes.length,
				sequence: calls.length, tool: params.tool, elapsedMs: 1, outcome: "completed",
				result: guest.exports.run(), effects: staged, effectsApplied: false,
			} };
		},
	}, device, { readVoice });
	return { calls, run: (args) => surface.call("wasm.run", args) };
}

// Independent SHA-256 values from wat2wasm on the reviewed examples/board fixtures.
test("dance and mail upload the reviewed binaries with their own labels and original cues", async () => {
	for (const [preset, clip, hash] of [
		["dance", 2, "53ba612893133bca164995ed564775f05131261103379e708f7986a5933e59fd"],
		["mail", 1, "7f024ee98e9fb0ab15bd665fd5c518a71da9d6aebe38a8652beb3085f5fe9985"],
	]) {
		const b = board();
		const { value } = await b.run({ preset, wat: "", module: "", tool: preset === "mail" ? "" : undefined });
		assert.equal(value.moduleSha256, hash);
		assert.equal(value.result, 1);
		assert.deepEqual(value.effects, effects(clip));
		assert.deepEqual(b.calls, [["wasm.run", { module: b.calls[0][1].module, tool: preset }]]);
	}
});

test("clap changes only the reviewed peak constant and checks it before staging any effects", async () => {
	for (const [peak, hash] of [
		[2000, "57b41d1f8fc76cf4a650c33e89d1fa27b4a9c06e20c375c83f29617284a9201c"],
		[500, "cc57ffcb943a0162da1795433365ece67b2193ddc06033c5e0854aa0bf6ae696"],
		[2431, "9e7eeca20e78114918d024fc11aa8f205b1cac8dc7e36ecd651df09a017a1987"],
		[32768, "9c4043668998a04cec985671de0085d73b20bebae9de571c84e1f0647561e3b9"],
	]) {
		for (const [reading, id, result] of [[peak, event, 1], [peak - 1, event, 0], [peak, "a".repeat(32), 0], [0, event, 0]]) {
			const b = board({ peak: reading });
			const { value } = await b.run({ preset: "clap", tool: "clap", event: id, peak });
			assert.equal(value.moduleSha256, hash);
			assert.equal(value.result, result);
			assert.deepEqual(value.effects, result ? effects(2) : []);
			assert.deepEqual(b.calls, [["wasm.run", { module: b.calls[0][1].module, tool: "clap", event: id }]]);
		}
	}
});

const clap = { preset: "clap", peak: 2000, event };

test("only a named StackChan K151 can run presets and clap also requires event binding", async () => {
	for (const patch of [
		{ kind: "desktop" }, { device: undefined },
		{ device: { ...hello.device, maker: "Other" } }, { device: { ...hello.device, model: "StackChan" } },
		{ features: { "wasm.mic_event": true } }, { features: { "wasm.named": { off: "unavailable" } } },
	]) {
		const b = board({ device: { ...hello, ...patch } });
		for (const args of [{ preset: "dance" }, { preset: "mail" }, clap]) {
			await assert.rejects(b.run(args), { kind: "unsupported" });
		}
		assert.deepEqual(b.calls, []);
	}
	const b = board({ device: { ...hello, features: { "wasm.named": true } } });
	await assert.rejects(b.run(clap), { kind: "unsupported" });
	assert.deepEqual(b.calls, []);
	await b.run({ preset: "dance" });
});

test("invalid or ambiguous inputs cannot read a file or dispatch a guest", async () => {
	const reads = [];
	const b = board({ readVoice: async file => { reads.push(file); } });
	const wat = "(module)";
	const module = "AGFzbQEAAAA=";
	for (const args of [
		{}, { preset: "" }, { preset: "other" }, { preset: 1 }, { preset: null },
		{ preset: "dance", wat }, { preset: "mail", module }, { ...clap, module, wat },
		{ preset: "dance", tool: "mail" }, { ...clap, tool: "dance" }, { preset: "mail", tool: null },
		{ preset: "clap", event }, { preset: "clap", peak: 2000 }, { ...clap, event: "" },
		{ ...clap, event: event.toUpperCase() }, { ...clap, event: event.slice(1) },
		...[499, 32769, 500.5, NaN, Infinity, null, "2000", true].map(peak => ({ ...clap, peak })),
		{ preset: "mail", event }, { preset: "dance", event }, { preset: "mail", peak: 500 },
		{ preset: "dance", peak: 500 }, { wat, peak: 500 }, { module, peak: 500 },
		{ ...clap, voice_file: "clip.wav" },
	]) await assert.rejects(b.run(args), { kind: "invalid" });
	assert.deepEqual(reads, []);
	assert.deepEqual(b.calls, []);
});

test("a voice override changes only the final cue and appends the authorized audio with no fallback", async () => {
	const wav = Buffer.from("524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000", "hex");
	for (const preset of ["dance", "mail"]) {
		const args = { preset, voice_file: "cue.wav" };
		const reads = [];
		const b = board({ readVoice: async file => { reads.push(file); return wav; } });
		const { value } = await b.run(args);
		assert.deepEqual(reads, ["cue.wav"]);
		assert.deepEqual(value.effects, effects(3));
		assert.equal(value.simulated, true);
		assert.equal(value.effectsApplied, false);
		const { module } = b.calls[0][1];
		assert.deepEqual(b.calls, [["wasm.run", { module, tool: preset }]]);
		const bytes = Buffer.from(module, "base64");
		const section = Buffer.concat([Buffer.from([0, 19, 17]), Buffer.from("board.voice.ulaw8"), Buffer.from([255])]);
		assert.deepEqual(bytes.subarray(-section.length), section);
		assert.equal(createHash("sha256").update(bytes.subarray(0, -section.length)).digest("hex"),
			"cd1f7f85cf11bff3beea5fdf003cd82cfe789288586b7ccb696e35be8187dc7a");
		for (const [host, kind] of [
			[{}, "unsupported"],
			[{ device: { ...hello, features: { "wasm.named": true } }, readVoice: async () => wav }, "unsupported"],
			[{ readVoice: async () => Buffer.alloc(0) }, "invalid"],
			[{ readVoice: async () => { throw Error("denied"); } }, "refused"],
		]) {
			const denied = board(host);
			await assert.rejects(denied.run(args), { kind });
			assert.deepEqual(denied.calls, []);
		}
	}
});

test("a stale event refusal is never retried as a manual call", async () => {
	const calls = [];
	const surface = createSurface({ async call(method, params) {
		calls.push([method, params]);
		return { ok: false, error: { code: "stale", message: "event expired" } };
	} }, hello);
	await assert.rejects(surface.call("wasm.run", clap), { kind: "stale", message: "event expired" });
	assert.deepEqual(calls, [["wasm.run", { module: calls[0][1].module, tool: "clap", event }]]);
});
