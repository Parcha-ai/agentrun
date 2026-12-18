import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSurface } from "../dist/surface/index.js";

const features = { "wasm.named": true, "wasm.frame_mono": true, "wasm.wait_ms": true, "wasm.voice_ulaw8": true };
const wat = `(module (import "board" "emit" (func $e (param i32 i32)))
  (func (export "run") (result i32)
    (call $e (i32.const 4) (i32.const 1))
    (call $e (i32.const 5) (i32.const 400))
    (i32.const 1)))`;
const frame = "1000000101" + "0".repeat(8179) + "101";
const input = { wat, tool: "badge", frame };
const display = { kind: "frame", value: 1 };
const pause = (value) => ({ kind: "wait", value });
const clip = { kind: "clip", value: 3 };

function fixture(patch = {}, offered = features, wav) {
	const calls = [];
	const surface = createSurface({
		async call(method, params) {
			assert.equal(method, "wasm.run");
			assert.deepEqual(Object.keys(params).sort(), offered["wasm.named"] ? ["module", "tool"] : ["module"]);
			const bytes = Buffer.from(params.module, "base64");
			calls.push(bytes);
			return { ok: true, value: {
				moduleSha256: createHash("sha256").update(bytes).digest("hex"), moduleBytes: bytes.length,
				tool: params.tool, elapsedMs: 403, sequence: 1, outcome: "completed", result: 1,
				effectsApplied: true, screenRendered: true, effects: [display, pause(400)], ...patch,
			} };
		},
	}, { protocol: "0.3", kind: "embedded", groups: ["wasm"], features: offered }, { readVoice: async () => wav });
	return { calls, run: (args = input) => surface.call("wasm.run", args) };
}

test("a 128 by 64 image becomes one MSB-first custom section in the original Wasm call", async () => {
	const board = fixture();
	const { value } = await board.run();
	assert.deepEqual(value.effects, [display, pause(400)]);
	assert.equal(board.calls.length, 1);
	const [bytes] = board.calls;
	const sections = WebAssembly.Module.customSections(new WebAssembly.Module(bytes), "board.frame.mono");
	assert.equal(sections.length, 1);
	const expected = Buffer.alloc(1024);
	expected[0] = 0x81;
	expected[1] = 0x40;
	expected[1023] = 0x05;
	assert.deepEqual(Buffer.from(sections[0]), expected);
	assert.equal(value.moduleSha256, createHash("sha256").update(bytes).digest("hex"));
	assert.ok(bytes.length < 1200);
});

test("frame data precedes the final voice section and shares its module budget", async () => {
	const audio = Buffer.from("524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000", "hex");
	const program = { ...input, voice_file: "welcome.wav", wat: wat.replace("(i32.const 1)))", "(call $e (i32.const 3) (i32.const 3)) (i32.const 1)))") };
	const board = fixture({ effects: [display, pause(400), clip] }, features, audio);
	await board.run(program);
	const [bytes] = board.calls;
	assert.ok(bytes.indexOf("board.frame.mono") < bytes.indexOf("board.voice.ulaw8"));
	assert.ok(bytes.subarray(-1).equals(Buffer.from([255])));
	function silence(seconds) {
		const size = 8000 * seconds * 2; // mono 16-bit samples
		const wav = Buffer.concat([audio.subarray(0, 44), Buffer.alloc(size)]);
		wav.writeUInt32LE(wav.length - 8, 4);
		wav.writeUInt32LE(size, 40);
		return wav;
	}
	const short = fixture({ effects: [display, pause(400), clip] }, features, silence(1));
	await short.run(program);
	assert.equal(short.calls[0].length, bytes.length + 8000); // 7999 more samples and a two-byte section length
	const full = fixture({}, features, silence(2));
	await assert.rejects(full.run(program), { kind: "invalid", message: /16 KiB/ });
	assert.equal(full.calls.length, 0);
});

test("decline malformed images, undeclared output, and hidden frame sections before dispatch", async () => {
	const board = fixture();
	for (const invalid of [frame.slice(8), frame + "00000000", frame.slice(1), frame + "1", frame.slice(1) + "\n", frame.replace("1", "²"), [], 1]) {
		await assert.rejects(board.run({ ...input, frame: invalid }), { kind: "invalid" });
	}
	const original = fixture();
	await original.run();
	await assert.rejects(board.run({ module: original.calls[0].toString("base64") }), { kind: "invalid", message: /frame/ });
	assert.equal(board.calls.length, 0);
	const older = fixture({}, { "wasm.named": true });
	await assert.rejects(older.run(), { kind: "unsupported" });
	assert.equal(older.calls.length, 0);
});

test("require a matching display acknowledgement and bounded waits, with no re-dispatch", async () => {
	for (const effects of [[display, display], [pause(400)], [{ ...display, value: 2 }], [display, pause(0)],
		[display, pause(1001)], [display, pause(1.25)], [display, pause(1000), pause(1000), pause(1)]]) {
		const board = fixture({ effects, elapsedMs: 2100 });
		await assert.rejects(board.run(), { kind: "refused", message: /uncertain/i });
		assert.equal(board.calls.length, 1);
	}
	for (const patch of [{ screenRendered: undefined }, { effectsApplied: false }]) {
		const board = fixture(patch);
		await assert.rejects(board.run(), { kind: "refused", message: /uncertain/i });
	}
	const wait = fixture({ effects: [pause(250)] }, { "wasm.named": true });
	await assert.rejects(wait.run({ wat, tool: "pause" }), { kind: "refused", message: /uncertain/i });
	const phantom = fixture();
	await assert.rejects(phantom.run({ wat, tool: "badge" }), { kind: "refused", message: /uncertain/i });
	const simulated = fixture({ effectsApplied: false, screenRendered: undefined }, { ...features, "wasm.simulated": true });
	assert.equal((await simulated.run()).value.simulated, true);
	const rejected = fixture({ outcome: "rejected", result: undefined, reason: "limit", effects: [], effectsApplied: false });
	assert.equal((await rejected.run()).value.outcome, "rejected");
});

test("the elapsed time covers every applied wait, even when each pause would fit on its own", async () => {
	const effects = [display, pause(100), pause(300)];
	const short = fixture({ effects, elapsedMs: 399 });
	await assert.rejects(short.run(), { kind: "refused", message: /uncertain/i });
	assert.equal(short.calls.length, 1);
	assert.equal((await fixture({ effects, elapsedMs: 400 }).run()).value.elapsedMs, 400);
	const preview = { effects, elapsedMs: 1, effectsApplied: false, screenRendered: undefined };
	const simulation = fixture(preview, { ...features, "wasm.simulated": true });
	assert.equal((await simulation.run()).value.simulated, true);
	const unapplied = fixture({ ...preview, effects: [pause(400)] });
	assert.equal((await unapplied.run({ wat, tool: "pause" })).value.effectsApplied, false);
});

test("a frame on an unnamed board can omit the byte count but cannot contradict it", async () => {
	const { "wasm.named": _, ...unnamed } = features;
	const args = { wat, frame };
	const accepted = fixture({ moduleBytes: undefined }, unnamed);
	assert.deepEqual((await accepted.run(args)).value.effects, [display, pause(400)]);
	await assert.rejects(fixture({ moduleBytes: 1 }, unnamed).run(args), /uncertain/);
	await assert.rejects(fixture({ moduleBytes: undefined }).run(), /uncertain/);
});
