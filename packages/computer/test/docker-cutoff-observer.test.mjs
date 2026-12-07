import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { observeCutoff } from "./docker/cutoff-observer.mjs";

test("a clean nested exit before the cutoff reports why no SIGTERM was sent", async (t) => {
	const ended = Promise.withResolvers();
	const poll = Promise.withResolvers();
	const stdout = new PassThrough();
	t.after(() => stdout.destroy());
	const result = observeCutoff({
		ended: ended.promise, stdout, readNames: () => ["fixture"], exists: () => false,
		early: false, logged: 1, pause: () => poll.promise,
	});
	ended.resolve({ code: 0, signal: null });
	poll.resolve();
	await assert.rejects(result, /the nested run ended before SIGTERM/);
});

test("the observer inspects the announced container after the nested fixture is ready", async (t) => {
	const ended = Promise.withResolvers();
	const poll = Promise.withResolvers();
	const stdout = new PassThrough();
	t.after(() => stdout.destroy());
	let ready = false;
	const checked = [];
	const result = observeCutoff({
		ended: ended.promise, stdout, readNames: () => ["fixture"],
		exists: (name) => { checked.push({ name, ready }); return ready; },
		early: false, logged: 1, pause: () => poll.promise,
	});
	ready = true;
	stdout.write("    # teardown-ready: fixture\n");
	poll.resolve();
	assert.deepEqual(await result, { seen: true, notYet: false, atCut: ["fixture"] });
	assert.deepEqual(checked, [{ name: "fixture", ready: true }]);
	stdout.end(Buffer.alloc(128 * 1024));
	await setImmediate();
	assert.equal(stdout.writableFinished, true, "output after readiness must drain");
});

test("the observer rejects an announcement for a container that is already gone", async (t) => {
	const ended = Promise.withResolvers();
	const stdout = new PassThrough();
	t.after(() => stdout.destroy());
	const result = observeCutoff({ ended: ended.promise, stdout, readNames: () => ["fixture"], exists: () => false });
	stdout.write("    # teardown-ready: fixture\n");
	await assert.rejects(result, /fixture, but it is not a live container of this run/);
});
