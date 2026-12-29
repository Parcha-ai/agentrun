import { createHash } from "node:crypto";
import type { Case } from "../types.js";

// (module (func (export "run") (result i32) (i32.const 42)))
const RETURN_42 = "AGFzbQEAAAABBQFgAAF/AwIBAAcHAQNydW4AAAoGAQQAQSoL";
// Same ABI, with a pan request followed by an infinite loop.
const LOOP = "AGFzbQEAAAABCgJgAn9/AGAAAX8CDgEFYm9hcmQEZW1pdAAAAwIBAQcHAQNydW4AAQoRAQ8AQQJBFBAAA0AMAAtBAAs=";

export const wasmCases: Case[] = [{
	id: "wasm.run-bounded",
	level: "core",
	group: "wasm",
	needs: ["wasm"],
	async run(t) {
		async function probe(module: string, expected: "completed" | "rejected") {
			const receipt = await t.call("wasm.run", { module });
			const hash = createHash("sha256").update(Buffer.from(module, "base64")).digest("hex");
			t.equal(receipt.moduleSha256, hash, "the receipt names the uploaded module");
			t.equal(receipt.outcome, expected, expected === "completed" ? "the module ran" : "the loop stops");
			t.equal(Number.isSafeInteger(receipt.elapsedMs) && receipt.elapsedMs >= 0, true, "elapsed time in milliseconds");
			t.equal(typeof receipt.effectsApplied, "boolean", "effectsApplied is required");
			t.deepEqual(receipt.effects, [], "the probe produced no effects");
			if (expected === "completed") {
				t.equal(receipt.reason, undefined, "no rejection reason on success");
				t.equal(receipt.result, 42, "the module's return value");
			} else {
				t.equal(typeof receipt.reason === "string" && !!receipt.reason.trim() && receipt.reason.length <= 256, true, "a rejection reason");
				t.equal(receipt.effectsApplied, false, "the trap applies no hardware effects");
				t.equal(receipt.result, undefined, "a rejected program has no result");
			}
		}
		await probe(RETURN_42, "completed");
		await probe(LOOP, "rejected");
		await probe(RETURN_42, "completed");
	},
}];
