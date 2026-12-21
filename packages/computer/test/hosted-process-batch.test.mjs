import assert from "node:assert/strict";
import test from "node:test";
import { eachAtMost } from "../dist/hosted/process.js";

test("host label reads stay bounded and retain list order when a later read completes first", async () => {
	const first = Promise.withResolvers();
	const started = [];
	const result = eachAtMost(["slow", "fast", "last"], 2, async (name) => {
		started.push(name);
		if (name === "slow") await first.promise;
		if (name === "fast") assert.deepEqual(started, ["slow", "fast"]);
		if (name === "last") first.resolve();
		return name.toUpperCase();
	});
	assert.deepEqual(started, ["slow", "fast"]);
	assert.deepEqual(await result, ["SLOW", "FAST", "LAST"]);
});
