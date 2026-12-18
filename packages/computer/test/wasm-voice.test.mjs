import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSurface } from "../dist/surface/index.js";

const wat = '(module (import "board" "emit" (func $emit (param i32 i32))) (func (export "run") (result i32) i32.const 3 i32.const 3 call $emit i32.const 1))';
const file = "Cue_1-test.wav";
const voice = { wat, voice_file: file };
const features = { "wasm.voice_ulaw8": true, "wasm.named": true, "wasm.mic_event": true };
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const name = "board.voice.ulaw8";

function chunk(id, bytes) {
	const header = Buffer.alloc(8);
	header.write(id);
	header.writeUInt32LE(bytes.length, 4);
	return Buffer.concat([header, bytes, Buffer.alloc(bytes.length % 2)]);
}

function riff(...chunks) {
	return chunk("RIFF", Buffer.concat([Buffer.from("WAVE"), ...chunks]));
}

function format(rate = 8000) {
	const fmt = Buffer.from("01000100401f0000803e000002001000", "hex");
	fmt.writeUInt32LE(rate, 4);
	fmt.writeUInt32LE(rate * 2, 8);
	return chunk("fmt ", fmt);
}

function wave(samples = [0], rate = 8000) {
	const pcm = Buffer.alloc(samples.length * 2);
	samples.forEach((s, i) => pcm.writeInt16LE(s, 2 * i));
	return riff(format(rate), chunk("data", pcm));
}

function board({ readVoice = async () => wave(), patch = {}, flags = features } = {}) {
	const calls = [];
	const reads = [];
	const surface = createSurface({
		async call(method, params, options) {
			const bytes = Buffer.from(params.module, "base64");
			calls.push({ method, params, bytes, signal: options.signal });
			return { ok: true, value: {
				moduleSha256: digest(bytes), moduleBytes: bytes.length, elapsedMs: 1, sequence: calls.length,
				tool: params.tool ?? "wasm.run", outcome: "completed", result: 1,
				effects: [{ kind: "clip", value: 3 }], effectsApplied: true, ...patch,
			} };
		},
	}, { groups: ["wasm"], kind: "embedded", features: flags }, readVoice ? {
		async readVoice(...args) {
			reads.push(args);
			return readVoice(...args);
		},
	} : {});
	return { calls, reads, run: (args = voice, signal) => surface.call("wasm.run", args, { signal }) };
}

function samples(bytes) {
	const sections = WebAssembly.Module.customSections(new WebAssembly.Module(bytes), name);
	assert.equal(sections.length, 1);
	return Buffer.from(sections[0]);
}

test("one authorized read yields one ordinary hashed upload with the final G.711 section", async () => {
	const pcm = [-32768, -32124, -31100, -716, -8, -1, 0, 1, 8, 716, 31100, 32124, 32767];
	const encoded = Buffer.from([0, 0, 1, 85, 126, 126, 255, 255, 254, 213, 129, 128, 128]);
	const signal = new AbortController().signal;
	const { calls, reads, run } = board({ readVoice: async () => new Uint8Array(wave(pcm)) });
	const tool = "speak", event = "a".repeat(32);
	const { value, text } = await run({ ...voice, tool, event, module: "" }, signal);
	assert.deepEqual(reads, [[file, signal]]);
	assert.equal(calls.length, 1);
	const [{ method, params, bytes, signal: sent }] = calls;
	assert.equal(method, "wasm.run");
	assert.equal(sent, signal);
	assert.deepEqual(params, { module: bytes.toString("base64"), tool, event });
	assert.deepEqual(samples(bytes), encoded);
	const tail = Buffer.concat([Buffer.from([0, 31, 17]), Buffer.from(name), encoded]);
	assert.deepEqual(bytes.subarray(-tail.length), tail);
	assert.equal(value.moduleSha256, digest(bytes));
	assert.equal(value.moduleBytes, bytes.length);
	assert.deepEqual(value.effects, [{ kind: "clip", value: 3 }]);
	assert.equal(value.effectsApplied, true);
	assert.deepEqual(JSON.parse(text), value);
});

test("16 kHz conversion suppresses above-band energy, keeps DC, and handles odd lengths", async () => {
	const alternating = Array.from({ length: 32000 }, (_, i) => i % 2 ? -24000 : 24000);
	const { calls, run } = board({ readVoice: async () => wave(alternating, 16000) });
	await run();
	const data = samples(calls[0].bytes);
	assert.equal(data.length, 16000);
	assert.ok(data.subarray(32, -32).every((s) => s === 255 || s === 127));
	const odd = board({ readVoice: async () => wave([716, 716, 716], 16000) });
	await odd.run();
	assert.deepEqual(samples(odd.calls[0].bytes), Buffer.from([213, 213]));
});

test("malformed, empty, oversized and over-duration files never reach a device", async () => {
	const data = chunk("data", Buffer.alloc(2));
	const malformed = [null, "audio", new ArrayBuffer(8), Buffer.alloc(0), wave([]), wave([1], 44100),
		wave(Array(16001).fill(0)), wave(Array(32001).fill(0), 16000), wave().subarray(0, -1),
		riff(format()), riff(data), riff(data, format()), riff(format(), format(), data), riff(format(), data, data),
		riff(format(), chunk("data", Buffer.alloc(1))), riff(format(), chunk("JUNK", Buffer.alloc(66000)), data)];
	for (const offset of [0, 4, 8, 12, 16, 20, 22, 28, 32, 34, 36, 40]) {
		const bad = wave();
		bad[offset] ^= 1;
		malformed.push(bad);
	}
	for (const bad of malformed) {
		const { run, calls } = board({ readVoice: async () => bad });
		await assert.rejects(run(), { kind: "invalid" });
		assert.equal(calls.length, 0);
	}
	const fitting = riff(format(), chunk("JUNK", Buffer.alloc(3945)), data);
	const ok = board({ readVoice: async () => fitting });
	await ok.run();
	assert.deepEqual(samples(ok.calls[0].bytes), Buffer.from([255]));
});

test("only a WAT call with a supported device and an authorized basename can read a voice", async () => {
	const { run, calls, reads } = board();
	for (const bad of ["../x.wav", "x/y.wav", "x\\y.wav", "x.wav\n", "https://host/x.wav", "file:x.wav",
		".wav", "-x.wav", "_x.wav", "x.WAV", "x.wav.wav", "a".repeat(81) + ".wav", "é.wav", null, 0, {}, [file]]) {
		await assert.rejects(run({ wat, voice_file: bad }), { kind: "invalid" });
	}
	for (const args of [{ module: "AGFzbQEAAAA=", voice_file: file }, { ...voice, wat: "bad" }, { wat, voice: "raw" }]) {
		await assert.rejects(run(args), { kind: "invalid" });
	}
	await assert.rejects(run(voice, AbortSignal.abort()), { name: "AbortError" });
	assert.deepEqual([reads, calls], [[], []]);
	for (const options of [{ readVoice: null }, { flags: {} }, { flags: { "wasm.voice_ulaw8": false } }]) {
		const b = board(options);
		await assert.rejects(b.run(), { kind: "unsupported" });
		assert.deepEqual([b.reads, b.calls], [[], []]);
	}
	const cancelled = new AbortController();
	const b = board({ readVoice: async () => { cancelled.abort(); return wave(); } });
	await assert.rejects(b.run(voice, cancelled.signal), { name: "AbortError" });
	assert.equal(b.calls.length, 0);
});

test("raw audio cannot bypass the reader, unrelated custom sections and static clips still work", async () => {
	const raw = (key) => Buffer.concat([Buffer.from("0061736d01000000", "hex"),
		Buffer.from([0, key.length + 2, key.length]), Buffer.from(key), Buffer.from([255])]).toString("base64");
	const { run, reads, calls } = board({ patch: { effects: [{ kind: "clip", value: 2 }] } });
	await assert.rejects(run({ module: raw(name) }), { kind: "invalid" });
	const module = raw(name + "x");
	await run({ module, voice_file: "" });
	assert.deepEqual(calls.map(c => c.params), [{ module }]);
	assert.deepEqual(reads, []);
});

test("combined Wasm budget includes the complete section and never truncates", async () => {
	const b = board({ readVoice: async () => wave(Array(16000).fill(0)) });
	const big = wat.slice(0, -1) + ' (memory 1) (data (i32.const 0) "' + "x".repeat(400) + '"))';
	await assert.rejects(b.run({ ...voice, wat: big }), { kind: "invalid", message: /16 KiB/ });
	assert.equal(b.calls.length, 0);
});

test("voice receipts require the whole module, support and one applied clip 3, with no retry", async () => {
	for (const patch of [{ moduleBytes: undefined }, { moduleBytes: 1 }, { moduleSha256: "a".repeat(64) },
		{ effectsApplied: false }, { effects: [] }, { effects: [{ kind: "clip", value: 2 }] },
		{ effects: [{ kind: "clip", value: 3 }, { kind: "clip", value: 0 }] }]) {
		const b = board({ patch, flags: { "wasm.voice_ulaw8": true } });
		await assert.rejects(b.run(), { kind: "refused", message: /do not retry/i });
		assert.equal(b.calls.length, 1);
	}
	for (const flags of [{}, features]) {
		const b = board({ flags });
		await assert.rejects(b.run({ wat }), { kind: "refused", message: /uncertain/ });
		assert.equal(b.calls.length, 1);
	}
	const refusal = board({ patch: { outcome: "rejected", reason: "instruction limit", result: undefined, effects: [], effectsApplied: false } });
	const { value } = await refusal.run();
	assert.equal(value.outcome, "rejected");
	assert.equal(value.reason, "instruction limit");
	assert.equal(refusal.calls.length, 1);
});

test("a stale capability or a failed reader cannot introduce an unapproved voice", async () => {
	const embedded = Buffer.concat([Buffer.from("0061736d01000000", "hex"), Buffer.from([0, 19, 17]), Buffer.from(name), Buffer.from([255])]);
	const stale = board({ flags: {} });
	await assert.rejects(stale.run({ module: embedded.toString("base64") }), { kind: "invalid" });
	assert.equal(stale.calls.length, 0);
	const denied = board({ readVoice: async () => { throw Error("private host detail"); } });
	await assert.rejects(denied.run(), err => err.kind === "refused" && !err.message.includes("private host detail"));
	assert.equal(denied.calls.length, 0);
});

test("RIFF boundary and odd padding are checked even after the audio chunk", async () => {
	const data = chunk("data", Buffer.alloc(32000));
	const full = riff(format(), data, chunk("JUNK", Buffer.alloc(33948)));
	assert.equal(full.length, 66000);
	const valid = board({ readVoice: async () => full });
	await valid.run({ wat, voice_file: "a".repeat(80) + ".wav" });
	assert.equal(samples(valid.calls[0].bytes).length, 16000);
	const truncated = riff(format(), data, chunk("JUNK", Buffer.of(1))).subarray(0, -1);
	truncated.writeUInt32LE(truncated.length - 8, 4);
	const tooLong = riff(format(), data, chunk("JUNK", Buffer.alloc(33950)));
	for (const bad of [truncated, tooLong, riff(format(), data, Buffer.of(1, 2))]) {
		const b = board({ readVoice: async () => bad });
		await assert.rejects(b.run(), { kind: "invalid" });
		assert.equal(b.calls.length, 0);
	}
});

const simulated = { ...features, "wasm.simulated": true };

test("simulator hello labels voice, static and rejected receipts without claiming hardware effects", async () => {
	for (const [args, patch] of [
		[voice, { simulated: false }],
		[{ wat }, { effects: [{ kind: "clip", value: 2 }] }],
		[voice, { outcome: "rejected", reason: "guest trap", result: undefined, effects: [] }],
	]) {
		const b = board({ flags: simulated, patch: { ...patch, effectsApplied: false } });
		const { value, text } = await b.run(args);
		assert.equal(value.simulated, true);
		assert.equal(value.effectsApplied, false);
		assert.equal(value.outcome, patch.outcome ?? "completed");
		assert.deepEqual(value.effects, patch.effects ?? [{ kind: "clip", value: 3 }]);
		assert.deepEqual(JSON.parse(text), value);
		assert.equal(b.calls.length, 1);
	}
});

test("a simulator must deny hardware effects and still confirm the exact upload and clip 3", async () => {
	for (const [args, patch] of [
		[voice, { effectsApplied: true }],
		[{ wat }, { effectsApplied: true, effects: [] }],
		[voice, { effectsApplied: undefined }],
		[voice, { moduleBytes: 1 }],
		[voice, { moduleSha256: "0".repeat(64) }],
		[voice, { effects: [] }],
		[voice, { effects: [{ kind: "clip", value: 2 }] }],
		[voice, { effects: [{ kind: "clip", value: 3 }, { kind: "clip", value: 3 }] }],
		[{ wat }, {}],
	]) {
		const b = board({ flags: simulated, patch: { effectsApplied: false, ...patch } });
		await assert.rejects(b.run(args), { kind: "refused", message: /do not retry/i });
		assert.equal(b.calls.length, 1);
	}
});

test("receipt fields and non-true hello flags cannot relax physical voice confirmation", async () => {
	for (const flags of [features, { ...features, "wasm.simulated": "true" }, { ...features, "wasm.simulated": false }]) {
		const forged = board({ flags, patch: { simulated: true, effectsApplied: false } });
		await assert.rejects(forged.run(), { kind: "refused", message: /clip 3/ });
		const { value } = await board({ flags, patch: { simulated: true } }).run();
		assert.equal("simulated" in value, false);
		assert.equal(value.effectsApplied, true);
	}
});
