// A hosted create's own connection, kept for the computer's first connect (src/hosted/provider.ts): the connection
// create opened and checked from inside (hello, the daemon's report, the network gate) is the one the first connect
// answers, with no read of the machine, no new bridge and no new hello. It is bound to the computer's ref (its machine id
// and its name), shared with network none's tripwire while its probe runs, and closed when the computer is released or
// deleted, or once the caller and the probe are both done with it; a first lease no connect took within KEPT_UNTAKEN_MS
// is closed then. Against the one fake host (test/fake-host.mjs).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { deferred, fakeHost, NETWORK_DESCRIPTOR, VERSION } from "./fake-host.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");

const SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };
const OPEN = { ...SPEC, network: "open" };
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const dir = mkdtempSync(join(tmpdir(), "computer-first-connect-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, Buffer.from("a stand-in for computerd, linux/amd64\n"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function setup(fakeOptions = {}) {
	const fake = fakeHost({ descriptor: NETWORK_DESCRIPTOR, ...fakeOptions });
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS });
	return { fake, provider };
}
let requests = 0;
const create = (provider, spec = SPEC) => provider.create(spec, { requestId: `first-${++requests}`, ...{} });
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
/** The bridges killed in machine id: each connection's close kills its bridge. */
const kills = (fake, id) => fake.events.filter(({ machine, what }) => machine === id && what === "kill stdio").length;
/** What connect asked of the host and the daemon: the machine reads, the bridges and the hellos. */
async function connectCounted(fake, provider, ref) {
	const [calls, bridges, hellos] = [fake.calls.length, fake.bridges ?? 0, fake.requests.filter(({ method }) => method === "hello").length];
	const connected = await provider.connect(ref);
	return {
		connected,
		gets: fake.calls.slice(calls).filter(([name, id]) => name === "get" && id === ref.id).length,
		bridges: (fake.bridges ?? 0) - bridges,
		hellos: fake.requests.filter(({ method }) => method === "hello").length - hellos,
	};
}
const turn = () => new Promise((done) => setImmediate(done));

test("the first connect after create answers create's own connection, its daemon checked there: no read of the machine, no new bridge, no new hello; it works, its close kills its bridge, and a second connect opens its own", async () => {
	for (const facts of [{}, { daemon: "pid1" }]) {
		const on = facts.daemon ?? "child";
		const { fake, provider } = setup({ facts });
		const ref = made(await create(provider, OPEN));
		const first = await connectCounted(fake, provider, ref);
		const connection = made(first.connected);
		assert.deepEqual([first.gets, first.bridges, first.hellos], [0, 0, 0], `${on}: no read, no bridge, no hello`);
		assert.equal(connection.hello.version, VERSION, on);
		assert.equal((await connection.client.call("ping", {})).ok, true, `${on}: it answers`);
		assert.equal(kills(fake, ref.id), 0, `${on}: open until its caller closes it`);
		await connection.close();
		assert.equal(kills(fake, ref.id), 1, `${on}: its close kills create's bridge`);
		const second = await connectCounted(fake, provider, ref);
		const again = made(second.connected);
		assert.deepEqual([second.gets, second.bridges, second.hellos], [1, 1, 1], `${on}: a second connect reads the machine and opens its own`);
		await again.close();
		made(await provider.release(ref, "delete"));
	}
});

test("network none: the first connect shares create's connection with the tripwire's probe still running; the caller's close leaves the probe its bridge, which is killed once both are done", async () => {
	const probing = deferred();
	let runs = 0;
	// The second exec.run is the tripwire's probe (the first is the gate's, inside create): held until the caller is done.
	const { fake, provider } = setup({
		onStep: async (method) => {
			if (method === "exec.run" && ++runs === 2) await probing.promise;
		},
	});
	const ref = made(await create(provider));
	assert.notEqual(ref.tripwire, undefined);
	const first = await connectCounted(fake, provider, ref);
	const connection = made(first.connected);
	assert.deepEqual([first.gets, first.bridges, first.hellos], [0, 0, 0], "no read, no bridge, no hello");
	assert.equal((await connection.client.call("ping", {})).ok, true, "a call beside the probe");
	await connection.close();
	await turn();
	assert.equal(kills(fake, ref.id), 0, "the probe still holds the bridge");
	probing.resolve();
	assert.deepEqual(await ref.tripwire, { ok: true, value: undefined }, "the tripwire passes on the shared connection");
	await turn();
	assert.equal(kills(fake, ref.id), 1, "killed once, when both are done");
	made(await provider.release(ref, "delete"));
	assert.equal(kills(fake, ref.id), 1, "never twice");
});

test("create's connection is bound to its ref: a connect naming its machine id under another name never takes it, and is refused as before; the computer's own connect then does", async () => {
	const { fake, provider } = setup();
	const ref = made(await create(provider, OPEN));
	const stranger = await connectCounted(fake, provider, { id: ref.id, name: "computer-0123456789ab" });
	assert.equal(stranger.connected.ok, false);
	assert.equal(stranger.connected.error.code, "not_found");
	assert.equal(stranger.gets, 1, "read as any connect is, and refused for the name");
	assert.equal(kills(fake, ref.id), 0, "create's connection untouched");
	const own = await connectCounted(fake, provider, ref);
	assert.deepEqual([own.gets, own.bridges], [0, 0], "the computer's own connect takes it");
	await made(own.connected).close();
	made(await provider.release(ref, "delete"));
});

test("a desktop's first connect answers the hello read once its display answered: a desktop, never the linux hello read before it", async () => {
	const fake = fakeHost();
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, kind: "desktop" });
	const ref = made(await create(provider));
	const first = await connectCounted(fake, provider, ref);
	const connection = made(first.connected);
	assert.deepEqual([first.gets, first.bridges, first.hellos], [0, 0, 0], "create's own connection");
	assert.equal(connection.hello.kind, "desktop");
	assert.ok(connection.hello.groups.includes("screen"), `the desktop's groups: ${connection.hello.groups}`);
	await connection.close();
	made(await provider.release(ref, "delete"));
});

test("create's connection goes to one connect alone: a second connect while the first is still open opens its own, and the first's close leaves it working", async () => {
	const { fake, provider } = setup();
	const ref = made(await create(provider, OPEN));
	const first = made((await connectCounted(fake, provider, ref)).connected);
	const second = await connectCounted(fake, provider, ref);
	const other = made(second.connected);
	assert.deepEqual([second.gets, second.bridges], [1, 1], "the second reads the machine and opens its own bridge");
	await first.close();
	assert.equal(kills(fake, ref.id), 1, "the first's close kills create's bridge alone");
	assert.equal((await other.client.call("ping", {})).ok, true, "the second still answers");
	await other.close();
	assert.equal(kills(fake, ref.id), 2);
	made(await provider.release(ref, "delete"));
});

test("network none: the caller closing create's connection twice counts once; the probe keeps its bridge until it ends", async () => {
	const probing = deferred();
	let runs = 0;
	const { fake, provider } = setup({
		onStep: async (method) => {
			if (method === "exec.run" && ++runs === 2) await probing.promise;
		},
	});
	const ref = made(await create(provider));
	const connection = made(await provider.connect(ref));
	await connection.close();
	await connection.close();
	await turn();
	assert.equal(kills(fake, ref.id), 0, "the probe still holds the bridge");
	probing.resolve();
	assert.deepEqual(await ref.tripwire, { ok: true, value: undefined });
	await turn();
	assert.equal(kills(fake, ref.id), 1);
	made(await provider.release(ref, "delete"));
});

test("network none: the caller closing create's connection by its client leaves the probe its bridge: the tripwire passes, the computer is not deleted, the bridge is killed once both are done; the client's close and the connection's count once", async () => {
	const probing = deferred();
	let runs = 0;
	const { fake, provider } = setup({
		onStep: async (method) => {
			if (method === "exec.run" && ++runs === 2) await probing.promise;
		},
	});
	const ref = made(await create(provider));
	const connection = made(await provider.connect(ref));
	assert.equal((await connection.client.call("ping", {})).ok, true);
	connection.client.close();
	await turn();
	assert.equal(kills(fake, ref.id), 0, "the client's close leaves the probe its bridge");
	await connection.close();
	connection.client.close();
	await turn();
	assert.equal(kills(fake, ref.id), 0, "the client's close and the connection's count once: the probe still holds the bridge");
	probing.resolve();
	assert.deepEqual(await ref.tripwire, { ok: true, value: undefined }, "the tripwire passes on its own lease");
	assert.notEqual(fake.machines.get(ref.id).deleted, true, "the computer is not deleted");
	assert.equal(fake.calls.filter(([name, id]) => name === "delete" && id === ref.id).length, 0, "no delete sent");
	await turn();
	assert.equal(kills(fake, ref.id), 1, "killed once, when both are done");
	made(await provider.release(ref, "delete"));
	assert.equal(kills(fake, ref.id), 1, "never twice");
});

test("network none: a caller's lease, closed by its client or its connection while the probe holds the bridge, keeps the close's promise: its call in flight answers gone at once, and a later call answers gone without reaching the daemon; the probe still passes on the bridge", async () => {
	for (const by of ["client", "connection"]) {
		const probing = deferred();
		const pinging = deferred();
		let [runs, holdPing] = [0, false];
		const { fake, provider } = setup({
			onStep: async (method) => {
				if (method === "exec.run" && ++runs === 2) await probing.promise;
				if (method === "ping" && holdPing) await pinging.promise;
			},
		});
		const ref = made(await create(provider));
		const connection = made(await provider.connect(ref));
		holdPing = true;
		const pending = connection.client.call("ping", {});
		await turn();
		const closedAt = Date.now();
		if (by === "client") connection.client.close();
		else await connection.close();
		const inFlight = await pending;
		assert.ok(Date.now() - closedAt < 500, `${by}: the call in flight answers at the close, not at a timeout`);
		await turn();
		assert.deepEqual(fake.notices.filter(({ machine, method }) => machine === ref.id && method === "$/cancelRequest").length, 1, `${by}: the daemon is told to cancel the call in flight`);
		assert.equal(inFlight.ok, false, `${by}: the call in flight fails`);
		assert.equal(inFlight.error.code, "gone", `${by}: as gone`);
		const pings = fake.requests.filter(({ method }) => method === "ping").length;
		const later = await connection.client.call("ping", {});
		assert.equal(later.ok, false, `${by}: a later call fails`);
		assert.equal(later.error.code, "gone", `${by}: as gone`);
		assert.equal(fake.requests.filter(({ method }) => method === "ping").length, pings, `${by}: the later call never reached the daemon`);
		assert.equal(kills(fake, ref.id), 0, `${by}: the probe still holds the bridge`);
		holdPing = false;
		pinging.resolve();
		probing.resolve();
		assert.deepEqual(await ref.tripwire, { ok: true, value: undefined }, `${by}: the tripwire passes on its own lease`);
		await turn();
		assert.equal(kills(fake, ref.id), 1, `${by}: killed once, when both are done`);
		made(await provider.release(ref, "delete"));
	}
});

test("network none: a lease holds none of its finished calls: their answers can be collected while the lease stays open", async () => {
	setFlagsFromString("--expose-gc");
	const gc = runInNewContext("gc");
	const probing = deferred();
	let runs = 0;
	const { provider } = setup({ onStep: async (method) => method === "exec.run" && ++runs === 2 && (await probing.promise) });
	const ref = made(await create(provider));
	const connection = made(await provider.connect(ref));
	const answers = [];
	for (let i = 0; i < 50; i++) {
		const answer = await connection.client.call("ping", {});
		assert.equal(answer.ok, true, "the call answers");
		answers.push(new WeakRef(answer));
	}
	for (let i = 0; i < 10; i++) {
		gc();
		await new Promise((done) => setImmediate(done));
	}
	// What the lease keeps grows with its calls; a constant few (the first and the latest) may be held elsewhere.
	const kept = answers.filter((held) => held.deref() !== undefined).length;
	assert.ok(kept <= 2, `no finished call's answer is kept by the open lease: ${kept} of 50 still reachable`);
	probing.resolve();
	assert.deepEqual(await ref.tripwire, { ok: true, value: undefined });
	await connection.close();
	made(await provider.release(ref, "delete"));
});

test("the first connect's client close is its connection's close: with no probe beside it, it kills the bridge, once, and the connection's close after it adds nothing", async () => {
	const { fake, provider } = setup();
	const ref = made(await create(provider, OPEN));
	const connection = made(await provider.connect(ref));
	connection.client.close();
	await turn();
	assert.equal(kills(fake, ref.id), 1, "the client's close kills create's bridge");
	await connection.close();
	assert.equal(kills(fake, ref.id), 1, "once");
	made(await provider.release(ref, "delete"));
});

test("a kept connection never outlives its bridge: when the vendor ends the machine (its bridge's stream ends, or fails), nothing is kept; a later connect reads the machine and answers gone, as before, and the dead bridge's connection is closed", async () => {
	for (const spec of [OPEN, SPEC]) {
		for (const stream of ["end", "error"]) {
			const on = `${spec.network}, ${stream}`;
			const { fake, provider } = setup();
			const ref = made(await create(provider, spec));
			if (spec.network === "none") assert.deepEqual(await ref.tripwire, { ok: true, value: undefined }, on);
			// The vendor ended it past its deadline: it reads it going (gone, no why) while it deletes it, and its bridges end.
			fake.vanish(ref.id, stream);
			fake.machines.get(ref.id).lingering = { reads: 100, state: "gone" };
			await turn();
			await turn();
			const after = await connectCounted(fake, provider, ref);
			assert.equal(after.gets, 1, `${on}: the full read`);
			assert.equal(after.connected.ok, false, `${on}: nothing kept for a machine whose bridge ended`);
			assert.equal(after.connected.error.code, "gone", on);
			assert.equal(after.bridges, 0, on);
			assert.equal(kills(fake, ref.id), 1, `${on}: the dead bridge's connection closed, never taken`);
		}
	}
});

test("a kept connection already taken keeps its caller's answers when its bridge ends: the caller's calls say the computer was deleted, and a later connect reads the machine", async () => {
	for (const stream of ["end", "error"]) {
		const { fake, provider } = setup();
		const ref = made(await create(provider, OPEN));
		const connection = made(await provider.connect(ref));
		fake.vanish(ref.id, stream);
		await turn();
		const call = await connection.client.call("ping", {});
		assert.equal(call.ok, false, stream);
		assert.equal(call.error.code, "gone", stream);
		assert.equal(call.error.goneReason, "provider_deleted", stream);
		assert.match(call.error.message, /was deleted/, stream);
		const after = await connectCounted(fake, provider, ref);
		assert.equal(after.gets, 1, stream);
		assert.equal(after.connected.ok, false, stream);
		await connection.close();
	}
});

test("a release naming the computer's machine id under another name is refused and leaves create's connection to the computer's own connect", async () => {
	const { fake, provider } = setup();
	const ref = made(await create(provider, OPEN));
	const stranger = await provider.release({ id: ref.id, name: "computer-0123456789ab" }, "delete");
	assert.equal(stranger.ok, false);
	assert.equal(stranger.error.code, "not_found");
	assert.equal(kills(fake, ref.id), 0, "create's connection untouched");
	const own = await connectCounted(fake, provider, ref);
	assert.deepEqual([own.gets, own.bridges], [0, 0], "still the computer's own connect's");
	await made(own.connected).close();
	made(await provider.release(ref, "delete"));
});

test("create's connection, never taken, is closed when the computer is released: its bridge killed before the delete", async () => {
	const { fake, provider } = setup();
	const ref = made(await create(provider, OPEN));
	assert.equal(kills(fake, ref.id), 0, "kept for the first connect");
	made(await provider.release(ref, "delete"));
	assert.equal(kills(fake, ref.id), 1, "killed with the release");
	const after = await connectCounted(fake, provider, ref);
	assert.equal(after.connected.ok, false, "nothing kept for a computer released");
	assert.equal(after.gets, 1);
});

test("create's connection, never taken, is closed by a release that finds the machine gone already (the vendor's own delete, its bridge left hung): no delete is sent, the bridge is killed all the same", async () => {
	const { fake, provider } = setup();
	const ref = made(await create(provider, OPEN));
	fake.vanish(ref.id, "hang");
	const deletes = fake.calls.filter(([name, id]) => name === "delete" && id === ref.id).length;
	made(await provider.release(ref, "delete"));
	assert.equal(fake.calls.filter(([name, id]) => name === "delete" && id === ref.id).length, deletes, "gone already: no delete sent");
	assert.equal(kills(fake, ref.id), 1, "create's hung bridge killed with the release");
});

test("create's connection is closed when the computer is deleted another way: network none's tripwire that finds an answer deletes it, and kills the bridge it shared; no connect after takes it", async () => {
	const { fake, provider } = setup({ box: { reached: ["1.1.1.1:443"] } });
	const ref = made(await create(provider));
	const wire = await ref.tripwire;
	assert.equal(wire.ok, false);
	assert.equal(fake.machines.get(ref.id).deleted, true);
	await turn();
	assert.equal(kills(fake, ref.id), 1, "the bridge killed with the delete");
	const after = await connectCounted(fake, provider, ref);
	assert.equal(after.connected.ok, false, "the deleted computer's connection is not answered");
	assert.equal(after.gets, 1);
	assert.equal(after.bridges, 0);
});

// The tripwire's probe shares create's connection with the caller's first traffic. A big answer draining through the
// vendor's stream holds every frame behind it, the probe's answer too, past the probe's bound (probeMs and the call's
// slack, CALL_SLACK_MS in src/hosted/process.ts): such a probe is tried once more on a bridge of its own.
const CALL_SLACK_MS = 5_000;
const PROBE_MS = 300;
const STALL_MS = PROBE_MS + CALL_SLACK_MS + 500;
/** A provider whose probe (the second exec.run) answers once asked.resolve() is called: after the test stalls the bridge. */
function probeHeld(box = {}) {
	const asked = deferred();
	let runs = 0;
	const fake = fakeHost({
		descriptor: NETWORK_DESCRIPTOR,
		box,
		onStep: async (method) => {
			if (method === "exec.run" && ++runs === 2) await asked.promise;
		},
	});
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, probeMs: PROBE_MS } });
	return { fake, provider, asked };
}
const probesTried = (fake, id) => fake.requests.filter(({ machine, method, params }) => machine === id && method === "exec.run" && params.argv[1] === "probe" && params.argv.includes("--connect")).length;
const deletesOf = (fake, id) => fake.calls.filter(([name, at]) => name === "delete" && at === id).length;

test("network none: a probe whose answer is held behind the caller's traffic on create's connection past its bound is tried once more on a bridge of its own: the tripwire passes, the computer is kept, the daemon is told to cancel the first, and the second bridge is killed once its probe ends", async () => {
	const { fake, provider, asked } = probeHeld();
	const ref = made(await create(provider));
	const connection = made(await provider.connect(ref));
	fake.stall(ref.id, STALL_MS);
	const call = connection.client.call("ping", {});
	asked.resolve();
	const wire = await ref.tripwire;
	assert.deepEqual(wire, { ok: true, value: undefined }, "a healthy computer passes");
	assert.notEqual(fake.machines.get(ref.id).deleted, true, "and is kept");
	assert.equal(deletesOf(fake, ref.id), 0, "no delete sent");
	assert.equal(probesTried(fake, ref.id), 2, "the outside addresses tried twice: on create's connection, then on a bridge of its own");
	assert.equal(fake.bridges, 2, "create's bridge and the probe's own");
	assert.ok(fake.notices.some(({ machine, method }) => machine === ref.id && method === "$/cancelRequest"), "the daemon is told to cancel the first probe");
	await turn();
	assert.equal(kills(fake, ref.id), 1, "the probe's own bridge killed once its probe ended; create's still the caller's");
	assert.equal((await call).ok, true, "the caller's call answers once the stream drains");
	await connection.close();
	assert.equal(kills(fake, ref.id), 2);
	made(await provider.release(ref, "delete"));
});

test("network none: the probe tried again on a bridge of its own still deletes a computer that reaches an outside address, in the probe's words", async () => {
	const { fake, provider, asked } = probeHeld({ reached: ["1.1.1.1:443"] });
	const ref = made(await create(provider));
	const connection = made(await provider.connect(ref));
	fake.stall(ref.id, STALL_MS);
	void connection.client.call("ping", {});
	asked.resolve();
	const wire = await ref.tripwire;
	assert.equal(wire.ok, false);
	assert.equal(wire.error.code, "refused");
	assert.match(wire.error.message, /was deleted: network: declared none, read back an answer from 1\.1\.1\.1:443/);
	assert.equal(fake.machines.get(ref.id).deleted, true);
	assert.equal(probesTried(fake, ref.id), 2);
	await connection.close();
});

test("network none: a probe that never answers, on create's connection or on a bridge of its own, deletes the computer, in words that say both", async () => {
	const fake = fakeHost({ descriptor: NETWORK_DESCRIPTOR, box: { tripwire: "hang" } });
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, probeMs: PROBE_MS } });
	const ref = made(await create(provider));
	const wire = await ref.tripwire;
	assert.equal(wire.ok, false);
	assert.equal(wire.error.code, "refused");
	assert.match(wire.error.message, /could not try the outside addresses, so it proves nothing: the probe in computer-[0-9a-f]{12} did not answer within 0\.3 s on create's connection, nor on a bridge of its own/);
	assert.equal(fake.machines.get(ref.id).deleted, true);
	assert.equal(probesTried(fake, ref.id), 2);
	assert.equal(fake.bridges, 2);
});

test("network none: a probe held past its bound whose bridge of its own does not open deletes the computer, in words that say both", async () => {
	const asked = deferred();
	let [runs, hellos] = [0, 0];
	const fake = fakeHost({
		descriptor: NETWORK_DESCRIPTOR,
		onStep: async (method) => {
			if (method === "exec.run" && ++runs === 2) await asked.promise;
			// The second hello is the retry's bridge's (create's is the first, and the first connect takes create's
			// connection with none): it never answers, so that bridge does not open.
			if (method === "hello" && ++hellos === 2) await new Promise(() => {});
		},
	});
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, probeMs: PROBE_MS } });
	const ref = made(await create(provider));
	const connection = made(await provider.connect(ref));
	fake.stall(ref.id, STALL_MS);
	void connection.client.call("ping", {});
	asked.resolve();
	const wire = await ref.tripwire;
	assert.equal(wire.ok, false);
	assert.equal(wire.error.code, "refused");
	assert.match(wire.error.message, /the probe in computer-[0-9a-f]{12} did not answer within 0\.3 s on create's connection, and a bridge of its own did not open: .*hello/);
	assert.equal(fake.machines.get(ref.id).deleted, true);
	assert.equal(probesTried(fake, ref.id), 1, "tried once: its own bridge never opened");
	assert.equal(fake.bridges, 2, "create's bridge and the one that did not open");
	await connection.close();
});

/** Resolves with the tripwire's answer and its ms since start, or with { late: true } once ms pass. */
async function tripwireWithin(ref, start, ms) {
	let timer;
	const late = new Promise((resolve) => (timer = setTimeout(() => resolve({ late: true }), ms)));
	const wire = await Promise.race([ref.tripwire.then((value) => ({ value, ms: performance.now() - start })), late]);
	clearTimeout(timer);
	return wire;
}
// The tripwire's slow path ends within twice the probe's bound: once on create's connection, once more on a bridge of
// its own, that bridge's open and close inside the second.
const TWICE_BOUND_MS = 2 * (PROBE_MS + CALL_SLACK_MS);

test("network none: the probe tried again on a bridge of its own whose open hangs ends within twice the probe's bound, its hello included, and deletes the computer in words that say both", { timeout: 30_000 }, async () => {
	const asked = deferred();
	let [runs, hellos] = [0, 0];
	// The open that gives up on its hello kills its bridge, and that kill hangs too.
	const fake = fakeHost({
		descriptor: NETWORK_DESCRIPTOR,
		killHangs: true,
		onStep: async (method) => {
			if (method === "exec.run" && ++runs === 2) await asked.promise;
			if (method === "hello" && ++hellos === 2) await new Promise(() => {});
		},
	});
	// helloMs and requestMs (a failed open's kill) well past twice the bound: the retry's open is held to the retry's own
	// deadline.
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, probeMs: PROBE_MS, helloMs: 20_000, requestMs: 20_000 } });
	const ref = made(await create(provider));
	const start = performance.now();
	const connection = made(await provider.connect(ref));
	fake.stall(ref.id, STALL_MS);
	void connection.client.call("ping", {});
	asked.resolve();
	const wire = await tripwireWithin(ref, start, TWICE_BOUND_MS + 2_000);
	assert.notEqual(wire.late, true, `the tripwire ended within ${TWICE_BOUND_MS} ms and its slack`);
	assert.equal(wire.value.ok, false);
	assert.match(wire.value.error.message, /did not answer within 0\.3 s on create's connection, and a bridge of its own did not open within 5\.3 s/);
	assert.equal(fake.machines.get(ref.id).deleted, true);
	void connection.close();
});

test("network none: the probe tried again on a bridge of its own whose kill hangs answers once its probe does, within twice the probe's bound", { timeout: 30_000 }, async () => {
	const asked = deferred();
	let runs = 0;
	const fake = fakeHost({
		descriptor: NETWORK_DESCRIPTOR,
		killHangs: true,
		onStep: async (method) => {
			if (method === "exec.run" && ++runs === 2) await asked.promise;
		},
	});
	// requestMs, which bounds a bridge's kill, well past twice the bound: the retry never waits on its bridge's kill.
	const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, probeMs: PROBE_MS, requestMs: 20_000 } });
	const ref = made(await create(provider));
	const start = performance.now();
	const connection = made(await provider.connect(ref));
	fake.stall(ref.id, STALL_MS);
	void connection.client.call("ping", {});
	asked.resolve();
	const wire = await tripwireWithin(ref, start, TWICE_BOUND_MS + 2_000);
	assert.notEqual(wire.late, true, `the tripwire ended within ${TWICE_BOUND_MS} ms and its slack, its bridge's kill still hanging`);
	assert.deepEqual(wire.value, { ok: true, value: undefined }, "a healthy computer passes");
	assert.equal(probesTried(fake, ref.id), 2);
	void connection.close();
});

test("network none: a probe the daemon answers is never tried again, whatever it says: one that ran out its own time, reached an outside address, errored, exited non-zero or wrote no report deletes the computer with no second bridge", async () => {
	for (const [box, words] of [
		[{ tripwire: "timed out" }, /the probe in computer-[0-9a-f]{12} did not end within 0\.3 s$/],
		[{ reached: ["1.1.1.1:443"] }, /read back an answer from 1\.1\.1\.1:443/],
		[{ tripwire: "error" }, /the probe in computer-[0-9a-f]{12} failed: exec\.run: the probe could not be started$/],
		[{ tripwire: "exit 1" }, /the probe in computer-[0-9a-f]{12} exited with 1: computerd probe: socket: too many open files$/],
		[{ tripwire: "garbage" }, /the probe in computer-[0-9a-f]{12} /],
	]) {
		const fake = fakeHost({ descriptor: NETWORK_DESCRIPTOR, box });
		const provider = new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, probeMs: PROBE_MS } });
		const ref = made(await create(provider));
		const wire = await ref.tripwire;
		assert.equal(wire.ok, false, JSON.stringify(box));
		assert.match(wire.error.message, words, JSON.stringify(box));
		assert.equal(fake.machines.get(ref.id).deleted, true, JSON.stringify(box));
		assert.equal(probesTried(fake, ref.id), 1, `${JSON.stringify(box)}: tried once`);
		assert.equal(fake.bridges, 1, `${JSON.stringify(box)}: no second bridge`);
	}
});

// How long create's connection waits for the computer's first connect (KEPT_UNTAKEN_MS in src/hosted/provider.ts): a
// first lease no connect took by then is closed, so a process that creates and never connects is held no longer.
const KEPT_UNTAKEN_MS = 10_000;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

test("create's connection that no connect took within KEPT_UNTAKEN_MS is closed then: its bridge killed, a later connect reads the machine and opens its own; one a connect took inside the bound stays its caller's past it; one network none's probe still holds keeps its bridge for the probe alone", async () => {
	const untaken = setup();
	const taken = setup();
	// A probe whose bound (probeMs and the call's slack) runs past KEPT_UNTAKEN_MS, held until after it.
	const probing = deferred();
	let runs = 0;
	const fake = fakeHost({ descriptor: NETWORK_DESCRIPTOR, onStep: async (method) => method === "exec.run" && ++runs === 2 && (await probing.promise) });
	const probed = { fake, provider: new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: { ...TIMEOUTS, probeMs: KEPT_UNTAKEN_MS } }) };
	const [a, b, c] = [made(await create(untaken.provider, OPEN)), made(await create(taken.provider, OPEN)), made(await create(probed.provider))];
	const connection = made(await taken.provider.connect(b));
	await sleep(KEPT_UNTAKEN_MS - 1_000);
	assert.equal(kills(untaken.fake, a.id), 0, "kept for the first connect until the bound");
	await sleep(1_500);
	assert.equal(kills(untaken.fake, a.id), 1, "closed at the bound: its bridge killed");
	const later = await connectCounted(untaken.fake, untaken.provider, a);
	assert.deepEqual([later.gets, later.bridges, later.hellos], [1, 1, 1], "nothing kept: a later connect reads the machine and opens its own");
	await made(later.connected).close();

	assert.equal(kills(taken.fake, b.id), 0, "a connection a connect took inside the bound is never closed by it");
	assert.equal((await connection.client.call("ping", {})).ok, true, "it answers past the bound");
	await connection.close();
	assert.equal(kills(taken.fake, b.id), 1, "its caller's close kills it");

	assert.equal(kills(probed.fake, c.id), 0, "the probe still holds create's bridge past the bound");
	const other = await connectCounted(probed.fake, probed.provider, c);
	assert.deepEqual([other.gets, other.bridges], [1, 1], "its first lease was closed at the bound: a connect opens its own");
	probing.resolve();
	assert.deepEqual(await c.tripwire, { ok: true, value: undefined }, "the probe passes on its own lease");
	await turn();
	assert.equal(kills(probed.fake, c.id), 1, "create's bridge killed once the probe is done");
	await made(other.connected).close();
	for (const [{ provider }, ref] of [[untaken, a], [taken, b], [probed, c]]) made(await provider.release(ref, "delete"));
});

// A process that creates a computer and never connects to it, on a fake whose bridges hold node's event loop as a real
// host's do (holdsLoop): the fake's own streams are in memory, so without it the process would exit whatever the provider
// kept open, and these would prove nothing.
const CHILD = `
const [mode, daemonPath, fakeUrl, providerUrl] = process.argv.slice(1);
const { fakeHost, NETWORK_DESCRIPTOR } = await import(fakeUrl);
const { HostedProvider } = await import(providerUrl);
const fake = fakeHost({ descriptor: NETWORK_DESCRIPTOR, holdsLoop: true });
const provider = new HostedProvider(fake.host, { daemonPath, timeouts: ${JSON.stringify(TIMEOUTS)} });
const made = await provider.create({ image: "img", lifetimeMs: 600_000, network: "open" }, { requestId: "child" });
if (!made.ok) throw new Error(made.error.message);
if (mode === "release" && !(await provider.release(made.value, "delete")).ok) throw new Error("the release failed");
process.stdout.write("created\\n");
`;
/** The child's exit (its code), and how long after its create answered (after, ms); killed past the bound and 8 s. */
async function childExit(mode) {
	const urls = [new URL("./fake-host.mjs", import.meta.url).href, new URL("../dist/hosted/provider.js", import.meta.url).href];
	const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD, mode, DAEMON_PATH, ...urls], { stdio: ["ignore", "pipe", "pipe"] });
	let [created, said] = [undefined, ""];
	child.stdout.on("data", (bytes) => bytes.toString().includes("created") && (created ??= Date.now()));
	child.stderr.on("data", (bytes) => (said += bytes));
	const cap = setTimeout(() => child.kill("SIGKILL"), KEPT_UNTAKEN_MS + 8_000);
	const [code, signal] = await once(child, "close");
	clearTimeout(cap);
	return { code, after: created === undefined ? undefined : Date.now() - created, said: signal === "SIGKILL" ? "still running past the bound and 8 s: killed" : said };
}

test("a process that creates a computer and never connects to it exits once KEPT_UNTAKEN_MS has passed: create's connection holds it no longer", async () => {
	const { code, after, said } = await childExit("keep");
	assert.equal(code, 0, said);
	assert.ok(after >= KEPT_UNTAKEN_MS - 1_000, `held by create's bridge until the bound: exited ${after} ms after its create`);
	assert.ok(after <= KEPT_UNTAKEN_MS + 3_000, `exited ${after} ms after its create, past the bound`);
});

test("a process that creates a computer and releases it exits at once: the release closed create's connection, and nothing waits for the bound", async () => {
	const { code, after, said } = await childExit("release");
	assert.equal(code, 0, said);
	assert.ok(after < 3_000, `exited ${after} ms after its release`);
});

test("a create that fails after its daemon answered leaves no connection kept: the computer deleted, its bridge killed", async () => {
	let lists = 0;
	const { fake, provider } = setup({
		onStep: async (method) => {
			// The last read of the name (converge.last, the third listing: the request's, then the first read's) fails once
			// the daemon answered: create gives the computer up.
			if (method !== "list" || ++lists !== 3) return;
			for (let i = 0; i < 500 && !fake.events.some(({ what }) => what === "daemon exec.run"); i++) await turn();
			throw new Error("503: the listing is down");
		},
	});
	const refused = await create(provider, OPEN);
	assert.equal(refused.ok, false, "create failed after its daemon answered");
	const [m] = [...fake.machines.values()];
	assert.equal(m.deleted, true);
	assert.equal(kills(fake, m.id), 1, "its bridge killed");
});

test("a create aborted after its daemon answered, before it answers, keeps nothing: the computer deleted, its bridge killed, and a connect to it reads the machine and is refused", async () => {
	const { fake, provider } = setup();
	const ending = new AbortController();
	// The reads from inside have ended and create's connection is kept: the caller aborts before create answers.
	const refused = await provider.create(OPEN, { requestId: `first-${++requests}`, signal: ending.signal, mark: (step) => step === "inside" && ending.abort() });
	assert.equal(refused.ok, false, "create was aborted");
	assert.equal(refused.error.code, "aborted", refused.error.message);
	const [m] = [...fake.machines.values()];
	assert.equal(m.deleted, true);
	assert.equal(kills(fake, m.id), 1, "its bridge killed");
	const after = await connectCounted(fake, provider, { name: m.labels["agentrun.computer.name"], id: m.id });
	assert.equal(after.connected.ok, false, "no connection was kept for it");
	assert.deepEqual([after.gets, after.bridges, after.hellos], [1, 0, 0], "connect read the machine, and opened nothing");
});
