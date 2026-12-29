import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { helloMismatch, kindCases, kindOf, PROTOCOL_VERSION } from "../dist/index.js";
import { createSurface } from "../dist/surface/index.js";

const hello = {
	protocol: "0.3", version: "0.3.0", os: "esp-idf", kind: "embedded", arch: "xtensa", groups: ["wasm"],
	device: { maker: "M5Stack", model: "StackChan K151" },
	features: { "wasm.named": true, "wasm.mic_event": true },
};
const wat = '(module (func (export "run") (result i32) i32.const 42))';
const module = "AGFzbQEAAAABBQFgAAF/AwIBAAcHAQNydW4AAAoGAQQAQSoL";
const bytes = Buffer.from(module, "base64");
const event = "0123456789abcdef".repeat(2);
const receipt = {
	moduleSha256: createHash("sha256").update(bytes).digest("hex"), moduleBytes: bytes.length,
	sequence: 1, tool: "answer", elapsedMs: 5, runtimeUs: 123, screenRendered: true,
	outcome: "completed", result: 42, effects: [], effectsApplied: false,
};

function device(value = receipt, features = hello.features) {
	const calls = [];
	const surface = createSurface({
		async call(method, params) {
			calls.push([method, params]);
			return { ok: true, value };
		},
	}, { ...hello, features });
	return { surface, calls };
}

test("an embedded computer pairs with only wasm at 0.3 and has its own conformance case", () => {
	assert.equal(PROTOCOL_VERSION, "0.2");
	const paired = { name: "Board", hello };
	assert.equal(helloMismatch(paired, hello), undefined);
	assert.equal(kindOf(hello), "embedded");
	for (const patch of [{ protocol: "0.2" }, { groups: [] }, { groups: ["wasm", "exec"] }, { os: "linux" }]) {
		assert.ok(helloMismatch(paired, { ...hello, ...patch }));
	}
	const ids = kindCases("embedded").map((c) => c.id);
	assert.ok(ids.includes("wasm.run-bounded") && !ids.includes("exec.argv"));
});

test("the surface compiles WAT and sends only the module, label and event, returning the device receipt", async () => {
	const { surface, calls } = device();
	assert.deepEqual(surface.ops, ["wasm.run"]);
	const answer = await surface.call("wasm.run", { wat, module: "", tool: "answer", event });
	assert.deepEqual(calls, [["wasm.run", { module, tool: "answer", event }]]);
	assert.deepEqual(answer.value, receipt);
	assert.deepEqual(JSON.parse(answer.text), receipt);
	assert.deepEqual(answer.images, []);
});

test("a rejected binary call with no effects stays a rejection and is never retried", async () => {
	const { result, ...rest } = receipt;
	const rejected = { ...rest, tool: "wasm.run", outcome: "rejected", reason: "instruction limit" };
	const { surface, calls } = device(rejected);
	assert.deepEqual((await surface.call("wasm.run", { module, event: "" })).value, rejected);
	assert.deepEqual(calls, [["wasm.run", { module }]]);
});

test("invalid inputs, unsupported features and cancellation prevent dispatch", async () => {
	const { surface, calls } = device();
	for (const args of [
		{}, { wat, module }, { wat: 1 }, { wat: " " }, { wat: "(module (func i32.add))" },
		{ wat: wat + ";;" + "é".repeat(8192) }, { module: module + " " }, { module: "AAAA" },
		{ module: Buffer.concat([bytes, Buffer.alloc(16384)]).toString("base64") },
		{ module, tool: "-no" }, { module, tool: "a".repeat(41) }, { module, event: event.toUpperCase() },
		{ module, typo: true },
	]) await assert.rejects(surface.call("wasm.run", args), { kind: "invalid" });
	await assert.rejects(surface.call("wasm.run", { wat }, { signal: AbortSignal.abort() }), { name: "AbortError" });
	assert.deepEqual(calls, []);
	const plain = device(receipt, {});
	for (const args of [{ module, tool: "answer" }, { module, event }]) {
		await assert.rejects(plain.surface.call("wasm.run", args), { kind: "unsupported" });
	}
	assert.deepEqual(plain.calls, []);
});

test("a mismatched or malformed receipt leaves one uncertain call, even without microphone support", async () => {
	for (const patch of [
		{ moduleSha256: "0".repeat(64) }, { moduleBytes: bytes.length + 1 }, { tool: "other" },
		{ sequence: 0 }, { result: 2 ** 31 }, { effects: Array(9).fill({ kind: "pan", value: 0 }) },
		{ effects: [{ kind: "pan", value: 46 }] }, { outcome: "rejected", effectsApplied: true },
	]) {
		const { surface, calls } = device({ ...receipt, ...patch }, { "wasm.named": true });
		await assert.rejects(surface.call("wasm.run", { module, tool: "answer" }), { kind: "refused", message: /uncertain/ });
		assert.equal(calls.length, 1);
	}
});

test("a lost response is never sent again", async () => {
	let calls = 0;
	const surface = createSurface({ async call() {
		calls++;
		return { ok: false, error: { code: "gone", message: "disconnected" } };
	} }, hello);
	await assert.rejects(surface.call("wasm.run", { module }), { kind: "gone", message: /uncertain/ });
	assert.equal(calls, 1);
});

test("a simulated call reports staged effects without claiming hardware action or forwarding extra data", async () => {
	const { screenRendered, ...base } = receipt;
	const effects = [{ kind: "led", value: 255 }, { kind: "pan", value: -45 }, { kind: "pan", value: 0 }, { kind: "clip", value: 2 }];
	const expected = { ...base, effects };
	const { surface } = device({ ...expected, extra: "unrelated", effects: effects.map((effect) => ({ ...effect, extra: "unrelated" })) });
	const answer = await surface.call("wasm.run", { module, tool: "answer" });
	assert.deepEqual(answer.value, expected);
	assert.deepEqual(JSON.parse(answer.text), expected);
});

test("the WAT nesting limit refuses the input before dispatch and leaves later calls usable", async () => {
	const { surface, calls } = device();
	const nested = "(module (func " + "(block ".repeat(65) + ")".repeat(67);
	await assert.rejects(surface.call("wasm.run", { wat: nested }), /nesting/);
	assert.equal(calls.length, 0);
	assert.equal((await surface.call("wasm.run", { wat, tool: "answer" })).value.result, 42);
	assert.equal(calls.length, 1);
});

test("flat and folded WAT control flow share a nesting limit", async () => {
	const { surface, calls } = device();
	for (const open of ["block ", "loop ", "i32.const 0 if "]) {
		const flat = open.repeat(63) + "end ".repeat(63);
		await assert.rejects(surface.call("wasm.run", { wat: "(module (func " + flat + "))" }), /nesting/);
	}
	for (const newline of ["\r", "\n", "\r\n"]) {
		const flat = "block ".repeat(63) + "end ".repeat(63);
		await assert.rejects(surface.call("wasm.run", { wat: "(module (func ;; comment" + newline + flat + "))" }), /nesting/);
	}
	const folded = "( (; head ;) block ".repeat(31), flat = "loop(; label ;)".repeat(32);
	for (const mixed of [
		folded + flat + "end ".repeat(32) + ")".repeat(31),
		flat + folded + ")".repeat(31) + "end ".repeat(32),
	]) {
		await assert.rejects(surface.call("wasm.run", { wat: "(module (func " + mixed + "))" }), /nesting/);
	}
	assert.equal(calls.length, 0);

	// The module and function use two levels. Labels, strings, comments and siblings add no control depth.
	const sibling = "block $block end $block ";
	const note = "block ".repeat(70);
	const prefix = '(module (func (export "run") (export "' + note + '") (result i32) ;; ' + note + '\n(; (; ' + note + ' ;) ;) ';
	const valid = prefix + sibling.repeat(70) + "(; skip ;)" + "(block ".repeat(31) + "loop ".repeat(31) + "end ".repeat(31) + ")".repeat(31) + " i32.const 42))";
	const accepting = createSurface({
		async call(method, { module }) {
			const data = Buffer.from(module, "base64");
			return { ok: true, value: { ...receipt, moduleBytes: data.length, moduleSha256: createHash("sha256").update(data).digest("hex") } };
		},
	}, hello);
	assert.equal((await accepting.call("wasm.run", { wat: valid, tool: "answer" })).value.result, 42);
});
