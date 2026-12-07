// A run id is one server's: two servers on one vendor account can each have a run of the same id. Each server's run
// computers carry its id (agentrun.run.server) and are made under requests of its own (serve's claimRequestId: the server, the
// run's start, the run, the epoch). Against one fake account per provider, with two providers on it (one per server):
// neither server's create is answered with the other's computer, and neither server's releaseOlder (the takeover's first
// step, listing by the run and its server) releases, keeps or is fenced by the other's. The hosted adapter on its fake
// host, Orgo, whose names keep the run's hash with its server's, and Agent37's host on its fake REST API. No vendor, no
// network.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { releaseOlder } from "../dist/index.js";
import { API_URL, fakeRest, KEY as AGENT37_KEY, keyPair, PROXY } from "./fake-agent37.mjs";
import { fakeHost } from "./fake-host.mjs";
import { API, fakeOrgoApi, fakeOrgoChannel, KEY as ORGO_KEY, WORKSPACE } from "./fake-orgo.mjs";

const { HostedProvider } = await import("../dist/hosted/provider.js");
const orgo = await import("../dist/orgo.js");
const { Agent37Provider } = await import("../dist/agent37.js");

const RUN = "run-1";
const [A, B] = ["0123456789ab", "ba9876543210"];
const SERVER = "agentrun.run.server";
const STARTED = 1_764_547_200_000;
/** serve's request for a claim of RUN on `server` at `epoch`: the server, the run's start, the run, the epoch. */
const requestOf = (server, epoch) => `${server}:${STARTED}:${RUN}#${epoch}`;
/** serve's labels for a computer of RUN on `server` at `epoch` (runLabels with the server). */
const labelsOf = (server, epoch) => ({ "agentrun.run": RUN, "agentrun.epoch": String(epoch), [SERVER]: server });
const only = (server) => ({ labels: { [SERVER]: server } });

const dir = mkdtempSync(join(tmpdir(), "computer-server-scoped-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, "a stand-in for computerd, linux/amd64\n");
test.after(() => rmSync(dir, { recursive: true, force: true }));

const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
const ids = (refs) => refs.map((ref) => ref.id).sort();

const HOSTED_TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 1_000, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5, listedMs: 500, listedStableMs: 0, mountMs: 2_000 };
const HOSTED_SPEC = { image: "img", lifetimeMs: 600_000, network: "none" };

test("hosted: two servers' runs of one id on one account each get a machine of their own, and each server's releaseOlder releases and is fenced by its own alone", async () => {
	const fake = fakeHost();
	const [onA, onB] = [A, B].map(() => new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: HOSTED_TIMEOUTS }));
	const a1 = made(await onA.create({ ...HOSTED_SPEC, labels: labelsOf(A, 1) }, { requestId: requestOf(A, 1) }));
	const b1 = made(await onB.create({ ...HOSTED_SPEC, labels: labelsOf(B, 1) }, { requestId: requestOf(B, 1) }));
	assert.notEqual(a1.id, b1.id, "B's create is never answered with A's machine");
	assert.notEqual(a1.name, b1.name, "nor made under its name");
	// The request both claims had before it carried the server: B's create by A's request is refused, never answered with
	// A's machine (its labels name another server).
	const clash = await onB.create({ ...HOSTED_SPEC, labels: labelsOf(B, 1) }, { requestId: requestOf(A, 1) });
	assert.equal(clash.ok, false, "a create by another server's request is refused");
	assert.equal(clash.error.code, "exists", clash.error.message);

	// A's next claim (epoch 2) takes A's run over: it releases A's epoch-1 machine, never B's.
	const a2 = made(await onA.create({ ...HOSTED_SPEC, labels: labelsOf(A, 2) }, { requestId: requestOf(A, 2) }));
	const released = await releaseOlder(onA, RUN, 2, only(A));
	assert.equal(released.ok, true, released.ok ? "" : released.error.message);
	assert.deepEqual(ids(released.value.released), [a1.id], "A's earlier machine alone");
	assert.deepEqual(ids(released.value.kept), [a2.id], "A's own machine of this epoch is kept, and B's is not A's to keep");
	assert.deepEqual(fake.live().map((m) => m.id).sort(), [a2.id, b1.id].sort(), "B's machine runs on");
	// B's run at epoch 1 is not fenced by A's epoch-2 machine: B's release sees B's machines alone.
	const theirs = await releaseOlder(onB, RUN, 1, only(B));
	assert.equal(theirs.ok, true, theirs.ok ? "" : `B's claim was fenced by another server's machine: ${theirs.error.message}`);
	assert.deepEqual(ids(theirs.value.kept), [b1.id]);
	assert.deepEqual(theirs.value.released, []);
	assert.deepEqual(fake.live().map((m) => m.id).sort(), [a2.id, b1.id].sort());
});

const ORGO_TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 500, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5 };
const ORGO_SPEC = { image: "linux", lifetimeMs: 30 * 60_000, network: "none" };

test("Orgo: two servers' runs of one id in one workspace each get a computer of their own, listed by the run and its server off the name alone, stopped too, and each server's releaseOlder releases its own alone", async () => {
	const api = fakeOrgoApi();
	const channel = fakeOrgoChannel();
	const [onA, onB] = [A, B].map(() => orgo.create({ apiKey: ORGO_KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: api.fetch, channel, daemonPath: DAEMON_PATH, timeouts: ORGO_TIMEOUTS }));
	const a1 = made(await onA.create({ ...ORGO_SPEC, labels: labelsOf(A, 1) }, { requestId: requestOf(A, 1) }));
	const b1 = made(await onB.create({ ...ORGO_SPEC, labels: labelsOf(B, 1) }, { requestId: requestOf(B, 1) }));
	assert.notEqual(a1.id, b1.id, "B's create is never answered with A's computer");
	const left = () => [...api.computers.values()].filter((record) => !record.deleted).map((record) => record.id).sort();

	// Each server's listing by the run and its server: its own computer alone, proved by the name with nothing run in a
	// computer, so a stopped one is listed too.
	api.computers.get(b1.id).status = "frozen";
	api.computers.get(a1.id).status = "frozen";
	const reads = channel.calls.length;
	const listedA = made(await onA.list({ "agentrun.run": RUN, [SERVER]: A }));
	const listedB = made(await onB.list({ "agentrun.run": RUN, [SERVER]: B }));
	assert.deepEqual(listedA.map((info) => info.ref.id), [a1.id]);
	assert.deepEqual(listedB.map((info) => info.ref.id), [b1.id]);
	assert.deepEqual(listedA[0].labels, labelsOf(A, 1), "listed with the run and the server asked, and the name's epoch");
	assert.equal(listedA[0].state, "stopped");
	assert.equal(channel.calls.length, reads, "the name proves the run and its server: no labels file is read");
	api.computers.get(b1.id).status = "running";
	api.computers.get(a1.id).status = "running";

	// A's next claim (epoch 2) takes A's run over: it releases A's epoch-1 computer, never B's.
	const released = await releaseOlder(onA, RUN, 2, only(A));
	assert.equal(released.ok, true, released.ok ? "" : released.error.message);
	assert.deepEqual(ids(released.value.released), [a1.id], "A's computer alone");
	assert.deepEqual(left(), [b1.id], "B's computer runs on");
});

test("Agent37: two servers' machines of one run id in one workspace: each server's releaseOlder releases its own alone", async () => {
	const rest = fakeRest();
	const provider = new Agent37Provider({ apiKey: AGENT37_KEY, sshKey: keyPair().private, ssh2: { Client: class {} }, fetch: rest.fetch, apiUrl: API_URL, proxyDomain: PROXY });
	const CTX = { timeoutMs: 10_000 };
	const machine = (server, n) => {
		const name = `computer-${String(n).padStart(12, "0")}`;
		return { name, image: "agent37-base", labels: { "agentrun.computer": "1", "agentrun.computer.name": name, "agentrun.computer.image": "agent37-base", ...labelsOf(server, 1) }, lifetimeMs: 600_000, egress: false };
	};
	const a = await provider.host.create(machine(A, 1), CTX);
	const b = await provider.host.create(machine(B, 2), CTX);
	const released = await releaseOlder(provider, RUN, 2, only(A));
	assert.equal(released.ok, true, released.ok ? "" : released.error.message);
	assert.deepEqual(ids(released.value.released), [a.id], "A's machine alone");
	assert.equal(rest.instances.has(a.id), false);
	assert.equal(rest.instances.has(b.id), true, "B's machine of the same run id is left as it is");
});

// One server removes run-1 and makes it again: the earlier run's computer, whose delete failed, is left at epoch 10, and
// the run made again claims at epochs 1 and 2. Its computers carry its start (agentrun.run.start), and serve lists and
// releases them by the run, its server and its start: the earlier run's computer, at a later epoch, is never released,
// kept or counted as a later claim's.
const START = "agentrun.run.start";
const [EARLIER, LATER] = [STARTED, STARTED + 60_000];
/** serve's request and labels for a computer of RUN on server A, of the run made at `start`, at `epoch`. */
const startedRequest = (start, epoch) => `${A}:${start}:${RUN}#${epoch}`;
const startedLabels = (start, epoch) => ({ ...labelsOf(A, epoch), [START]: String(start) });
const ofStart = (start) => ({ labels: { [SERVER]: A, [START]: String(start) } });

test("hosted and Orgo: a run made again under a freed id: the earlier run's computer at a later epoch (10) neither fences nor is released by the new run's releaseOlder at epoch 2, which releases the new run's epoch 1 alone; Orgo lists by the start off the name, stopped too", async () => {
	const fake = fakeHost();
	const api = fakeOrgoApi();
	const channel = fakeOrgoChannel();
	const providers = {
		hosted: { provider: new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: HOSTED_TIMEOUTS }), spec: HOSTED_SPEC, live: () => fake.live().map((m) => m.id).sort() },
		orgo: {
			provider: orgo.create({ apiKey: ORGO_KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: api.fetch, channel, daemonPath: DAEMON_PATH, timeouts: ORGO_TIMEOUTS }),
			spec: ORGO_SPEC,
			live: () => [...api.computers.values()].filter((record) => !record.deleted).map((record) => record.id).sort(),
		},
	};
	for (const [name, { provider, spec, live }] of Object.entries(providers)) {
		const old = made(await provider.create({ ...spec, labels: startedLabels(EARLIER, 10) }, { requestId: startedRequest(EARLIER, 10) }));
		const one = made(await provider.create({ ...spec, labels: startedLabels(LATER, 1) }, { requestId: startedRequest(LATER, 1) }));
		const first = await releaseOlder(provider, RUN, 1, ofStart(LATER));
		assert.equal(first.ok, true, `${name}: the new run's epoch 1 fenced by the earlier run's epoch 10: ${first.ok ? "" : first.error.message}`);
		assert.deepEqual([ids(first.value.released), ids(first.value.kept)], [[], [one.id]], name);
		const two = made(await provider.create({ ...spec, labels: startedLabels(LATER, 2) }, { requestId: startedRequest(LATER, 2) }));
		const second = await releaseOlder(provider, RUN, 2, ofStart(LATER));
		assert.equal(second.ok, true, `${name}: ${second.ok ? "" : second.error.message}`);
		assert.deepEqual([ids(second.value.released), ids(second.value.kept)], [[one.id], [two.id]], `${name}: the new run's earlier claim's alone, and its own kept`);
		assert.deepEqual(live(), [old.id, two.id].sort(), `${name}: the earlier run's computer is left for its deadline`);
		// The earlier run's own listing, by its start, finds its computer alone.
		const earlier = await releaseOlder(provider, RUN, 11, ofStart(EARLIER));
		assert.equal(earlier.ok, true, `${name}: ${earlier.ok ? "" : earlier.error.message}`);
		assert.deepEqual(ids(earlier.value.released), [old.id], name);
		assert.deepEqual(live(), [two.id], name);
	}

	// Orgo keeps the run's hash in the name, with the server and the start: a listing by the run, the server and the start
	// is proved by the name alone, a stopped computer too, and names the start asked.
	const { provider } = providers.orgo;
	const kept = made(await provider.create({ ...ORGO_SPEC, labels: startedLabels(EARLIER, 11) }, { requestId: startedRequest(EARLIER, 11) }));
	const [ours] = providers.orgo.live().filter((id) => id !== kept.id);
	for (const id of [kept.id, ours]) api.computers.get(id).status = "frozen";
	const reads = channel.calls.length;
	const listed = made(await provider.list({ "agentrun.run": RUN, [SERVER]: A, [START]: String(LATER) }));
	assert.deepEqual(listed.map((info) => [info.ref.id, info.state]), [[ours, "stopped"]], "the new run's computer alone");
	assert.deepEqual(listed[0].labels, startedLabels(LATER, 2), "listed with the run, the server and the start asked, and the name's epoch");
	const listedEarlier = made(await provider.list({ "agentrun.run": RUN, [SERVER]: A, [START]: String(EARLIER) }));
	assert.deepEqual(listedEarlier.map((info) => info.ref.id), [kept.id], "the earlier run's computer, by its own start alone");
	assert.equal(channel.calls.length, reads, "the name proves the start: no labels file is read");
	assert.deepEqual(made(await provider.list({ "agentrun.run": RUN, [SERVER]: A })), [], "a listing that asks no start finds neither: their names hash the start in");
});

test("hosted and Orgo: a run made again under a freed id: the earlier run's computer at the new claim's own epoch (2) is never kept as that claim's, nor released or counted by the next claim's releaseOlder at epoch 3", async () => {
	const fake = fakeHost();
	const api = fakeOrgoApi();
	const channel = fakeOrgoChannel();
	const providers = {
		hosted: { provider: new HostedProvider(fake.host, { daemonPath: DAEMON_PATH, timeouts: HOSTED_TIMEOUTS }), spec: HOSTED_SPEC, live: () => fake.live().map((m) => m.id).sort() },
		orgo: {
			provider: orgo.create({ apiKey: ORGO_KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: api.fetch, channel, daemonPath: DAEMON_PATH, timeouts: ORGO_TIMEOUTS }),
			spec: ORGO_SPEC,
			live: () => [...api.computers.values()].filter((record) => !record.deleted).map((record) => record.id).sort(),
		},
	};
	for (const [name, { provider, spec, live }] of Object.entries(providers)) {
		const old = made(await provider.create({ ...spec, labels: startedLabels(EARLIER, 2) }, { requestId: startedRequest(EARLIER, 2) }));
		const two = made(await provider.create({ ...spec, labels: startedLabels(LATER, 2) }, { requestId: startedRequest(LATER, 2) }));
		const own = await releaseOlder(provider, RUN, 2, ofStart(LATER));
		assert.equal(own.ok, true, `${name}: ${own.ok ? "" : own.error.message}`);
		assert.deepEqual([ids(own.value.released), ids(own.value.kept)], [[], [two.id]], `${name}: the claim's own computer alone is kept as its own`);
		const three = made(await provider.create({ ...spec, labels: startedLabels(LATER, 3) }, { requestId: startedRequest(LATER, 3) }));
		const next = await releaseOlder(provider, RUN, 3, ofStart(LATER));
		assert.equal(next.ok, true, `${name}: ${next.ok ? "" : next.error.message}`);
		assert.deepEqual([ids(next.value.released), ids(next.value.kept)], [[two.id], [three.id]], `${name}: the new run's epoch 2 alone is released`);
		assert.deepEqual(live(), [old.id, three.id].sort(), `${name}: the earlier run's computer is left for its deadline`);
	}
});

test("Agent37: a run made again under a freed id: the earlier run's machine at epoch 10 neither fences nor is released by the new run's releaseOlder at epoch 2", async () => {
	const rest = fakeRest();
	const provider = new Agent37Provider({ apiKey: AGENT37_KEY, sshKey: keyPair().private, ssh2: { Client: class {} }, fetch: rest.fetch, apiUrl: API_URL, proxyDomain: PROXY });
	const CTX = { timeoutMs: 10_000 };
	const machine = (n, start, epoch) => {
		const name = `computer-${String(n).padStart(12, "0")}`;
		return { name, image: "agent37-base", labels: { "agentrun.computer": "1", "agentrun.computer.name": name, "agentrun.computer.image": "agent37-base", ...startedLabels(start, epoch) }, lifetimeMs: 600_000, egress: false };
	};
	const old = await provider.host.create(machine(1, EARLIER, 10), CTX);
	const one = await provider.host.create(machine(2, LATER, 1), CTX);
	const two = await provider.host.create(machine(3, LATER, 2), CTX);
	const released = await releaseOlder(provider, RUN, 2, ofStart(LATER));
	assert.equal(released.ok, true, released.ok ? "" : released.error.message);
	assert.deepEqual([ids(released.value.released), ids(released.value.kept)], [[one.id], [two.id]]);
	assert.deepEqual([rest.instances.has(old.id), rest.instances.has(two.id)], [true, true], "the earlier run's machine is left for its deadline");
});
