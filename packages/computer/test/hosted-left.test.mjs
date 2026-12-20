// ComputerError.left on the hosted adapter's give-up paths past hosted-provider.test.mjs's rows: the abort exception (an
// accepted delete whose wait for gone was aborted), a delete answered not found, a delete accepted whose machine still
// reads running past goneMs, and a name sweep whose delete is answered not found.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HostError } from "../dist/host.js";
import { fakeHost, NotFound } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");
const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hosted-left-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, "a stand-in for computerd, linux/amd64\n");
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const SPEC = { image: "agentrun/computer:test", lifetimeMs: 60_000, network: "none" };
let requests = 0;
const create = (provider, context = {}) => provider.create(SPEC, { requestId: `left-${++requests}`, ...context });

test("a give-up whose delete was accepted and whose wait for gone was aborted carries no left", async () => {
	const fake = fakeHost({ failed: "the image could not be pulled" });
	const stop = new AbortController();
	const host = { ...fake.host, delete: async (id, ctx) => { await fake.host.delete(id, ctx); stop.abort(new Error("the run was stopped")); } };
	const failed = await create(new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }), { signal: stop.signal });
	assert.equal(failed.ok, false);
	assert.match(failed.error.message, /was deleted, and the wait for it to go was aborted/, failed.error.message);
	assert.equal(failed.error.left, undefined, JSON.stringify(failed.error));
});

test("a give-up whose delete is refused while the run is stopped is still marked left (abort excepts only the wait)", async () => {
	const fake = fakeHost({ failed: "the image could not be pulled" });
	const stop = new AbortController();
	const host = { ...fake.host, delete: async () => { stop.abort(new Error("the run was stopped")); throw new HostError("vendor", "503 from the vendor"); } };
	const failed = await create(new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }), { signal: stop.signal });
	assert.equal(failed.ok, false);
	assert.match(failed.error.message, /could not be deleted \(.*503 from the vendor.*\)/, failed.error.message);
	assert.equal(failed.error.left, true, JSON.stringify(failed.error));
});

test("a give-up whose delete is answered not found (already gone) carries no left", async () => {
	const fake = fakeHost({ failed: "the image could not be pulled" });
	const host = { ...fake.host, delete: async (id, ctx) => { await fake.host.delete(id, ctx); throw new NotFound(`machine ${id} not found`); } };
	const failed = await create(new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }));
	assert.equal(failed.ok, false);
	assert.match(failed.error.message, /was deleted/, failed.error.message);
	assert.equal(failed.error.left, undefined, JSON.stringify(failed.error));
});

test("availability: a give-up whose delete was accepted but whose machine still reads running past goneMs is marked left", async () => {
	const fake = fakeHost({ failed: "the image could not be pulled", lingers: { reads: 1_000_000, state: "running" } });
	const failed = await create(new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }));
	assert.equal(failed.ok, false);
	assert.match(failed.error.message, /could not be deleted/, failed.error.message);
	assert.equal(failed.error.left, true, JSON.stringify(failed.error));
});

test("a broken create whose name sweep's delete is answered not found carries no left", async () => {
	const fake = fakeHost({ create: "broken" });
	const host = { ...fake.host, delete: async (id, ctx) => { await fake.host.delete(id, ctx); throw new NotFound(`machine ${id} not found`); } };
	const failed = await create(new HostedProvider(host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS }));
	assert.equal(failed.ok, false);
	assert.match(failed.error.message, /deleted and read back gone/, failed.error.message);
	assert.equal(failed.error.left, undefined, JSON.stringify(failed.error));
});
