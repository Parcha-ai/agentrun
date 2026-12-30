// CreateContext.startWithinMs: a machine still starting is given up as unstarted only where nothing was put in it, the
// create request's own body included (HostedProvider over the fake host; the bodies of Daytona's are in its own test).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { HostedProvider, releaseOlder } from "../dist/index.js";
import { FAKE_DESCRIPTOR, fakeHost } from "./fake-host.mjs";

const dir = mkdtempSync(join(tmpdir(), "starts-within-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const daemonPath = join(dir, "computerd");
writeFileSync(daemonPath, "a stand-in for computerd\n");
const TIMEOUTS = { requestMs: 1_000, createMs: 400, uploadMs: 1_000, execMs: 1_000, helloMs: 500, probeMs: 500, listMs: 1_000, goneMs: 300, pollMs: 5, listedMs: 50, listedStableMs: 0, mountMs: 1_000 };
const SPEC = { image: "img", lifetimeMs: 60_000, network: "none" };
const make = async ({ facts = {}, spec = {}, context = { startWithinMs: 100 }, answersAfterMs = 0, host = {} } = {}) => {
	const fake = fakeHost({ facts: { uniqueNames: true, startsInSeconds: true, ...facts }, starting: Number.MAX_SAFE_INTEGER, ...host });
	fake.host.deleteVolume = async () => true;
	const create = fake.host.create.bind(fake.host);
	fake.host.create = async (...args) => {
		const made = await create(...args);
		await new Promise((done) => setTimeout(done, answersAfterMs));
		return made;
	};
	const provider = new HostedProvider(fake.host, { daemonPath, timeouts: TIMEOUTS });
	return { fake, provider, answer: await provider.create({ ...SPEC, ...spec }, { requestId: "one", ...context }) };
};

test("a machine with nothing in it, still starting: unstarted, by its ref, its delete left to the caller", async () => {
	const { fake, answer } = await make();
	assert.equal(answer.ok, false);
	assert.equal(answer.error.code, "timeout");
	assert.deepEqual(answer.error.unstarted, { id: fake.live()[0].id, name: fake.live()[0].labels["agentrun.computer.name"] });
	assert.equal(answer.error.left, undefined);
	assert.equal(fake.calls.filter(([call]) => call === "delete").length, 0);
});

for (const [what, given] of [
	["not asked", { context: {} }],
	["a host whose machines may start slowly", { facts: { startsInSeconds: undefined } }],
]) {
	test(`${what}: waited for within createMs, then deleted here, never unstarted`, async () => {
		const { fake, answer } = await make(given);
		assert.equal(answer.ok, false);
		assert.equal(answer.error.unstarted, undefined);
		assert.equal(fake.live().length, 0);
	});
}

test("the vendor's answer itself comes after the time: given up at the first read that says starting, counted from the request", async () => {
	const { answer } = await make({ answersAfterMs: 200 });
	assert.equal(answer.error.code, "timeout");
	assert.notEqual(answer.error.unstarted, undefined);
});

test("a computer that mounts a named volume is never unstarted: its request put the caller's files in it", async () => {
	const descriptor = { ...FAKE_DESCRIPTOR, capabilities: FAKE_DESCRIPTOR.capabilities.map((one) => (one.kind === "linux" ? { ...one, volumes: { via: "fake volumes" } } : one)) };
	const { fake, answer } = await make({ spec: { volumes: { "/data": "vol-a" } }, host: { descriptor } });
	assert.equal(fake.calls.filter(([call]) => call === "create").length, 1);
	assert.equal(answer.ok, false);
	assert.equal(answer.error.unstarted, undefined, answer.error.message);
	assert.equal(fake.live().length, 0);
});

test("a listing leaves out a machine still starting unless asked; releaseOlder deletes one, and names one whose delete is refused", async () => {
	const labels = { "agentrun.run": "run-1", "agentrun.epoch": "1" };
	const { fake, provider, answer } = await make({ spec: { labels } });
	const { unstarted } = answer.error;
	assert.deepEqual((await provider.list(labels)).value, []);
	assert.deepEqual((await provider.list(labels, { starting: true })).value.map(({ ref, state }) => [ref.id, state]), [[unstarted.id, "starting"]]);
	const remove = fake.host.delete;
	fake.host.delete = async () => {
		throw new Error("409 state change in progress");
	};
	const strict = await releaseOlder(provider, "run-1", 2);
	assert.equal(strict.ok, false);
	const left = await releaseOlder(provider, "run-1", 2, { leaveStarting: true });
	assert.deepEqual(left.value?.starting, [unstarted]);
	fake.host.delete = remove;
	assert.deepEqual((await releaseOlder(provider, "run-1", 2)).value?.released, [unstarted]);
	assert.equal(fake.live().length, 0);
});
