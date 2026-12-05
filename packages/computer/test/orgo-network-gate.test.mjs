// Network none on an Orgo computer just started (src/orgo.ts), under the gate and tripwire the hosted providers run
// (src/isolation.ts networkGate): proven from the computer's own state before create answers (lo alone up, no route out,
// no resolver it can reach), in the targetless probe the read-back already runs; then the outside addresses and Orgo's
// agent's ports on both loopbacks tried beside the first call (CreatedComputer.tripwire), which deletes the computer and
// fails in words on any answer, and on any probe that did not end in a report. Against the fake Orgo (test/fake-orgo.mjs).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LOOPBACK_ROUTES } from "./fake-host.mjs";
import { API, fakeOrgoApi, fakeOrgoChannel, KEY, WORKSPACE } from "./fake-orgo.mjs";

const { create } = await import("../dist/orgo.js");

let requests = 0;
const newRequest = () => ({ requestId: `orgo-gate-${++requests}` });
const SPEC = { image: "linux", lifetimeMs: 30 * 60_000, network: "none", labels: { "agentrun.run": "run-1", "agentrun.epoch": "1" } };
const OWNED = { image: "linux", network: "none", labels: { "agentrun.run": "run-1", "agentrun.epoch": "1" }, owner: { agent: "agent-7" } };
const TIMEOUTS = { requestMs: 2_000, createMs: 2_000, uploadMs: 2_000, execMs: 2_000, helloMs: 500, probeMs: 1_000, listMs: 2_000, goneMs: 500, pollMs: 5 };
const TARGETS = ["1.1.1.1:443", "8.8.8.8:443"];
const dir = mkdtempSync(join(tmpdir(), "computer-orgo-gate-"));
const DAEMON_PATH = join(dir, "computerd");
writeFileSync(DAEMON_PATH, "a stand-in for computerd, linux/amd64\n");
test.after(() => rmSync(dir, { recursive: true, force: true }));

function setup(box = {}) {
	const api = fakeOrgoApi();
	const channel = fakeOrgoChannel({ box });
	const notes = [];
	const provider = create({ apiKey: KEY, workspaceId: WORKSPACE, apiUrl: API, fetch: api.fetch, channel, daemonPath: DAEMON_PATH, timeouts: TIMEOUTS, probeTargets: TARGETS, onNote: (note) => notes.push(note) });
	return { api, channel, provider, notes, box };
}
const made = (result) => {
	assert.equal(result.ok, true, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
	return result.value;
};
const only = (api) => {
	assert.equal(api.computers.size, 1);
	return [...api.computers.values()][0];
};
const probesOf = (channel, id) => channel.boxOf(id).probes;
const settled = async (promise) => {
	let done = false;
	void promise.then(() => (done = true));
	await new Promise((resolve) => setImmediate(resolve));
	return done;
};
const route = (family, dst, type, iface, table = 254) => ({ family, dst, type, table, iface });

test("Orgo create proves network none from inside before it answers: one probe with no target, its report the gate's; it answers without waiting on the outside addresses, which its tripwire tries beside", async () => {
	const { api, channel, provider } = setup({ tripwire: "hang" });
	const started = Date.now();
	const ref = made(await provider.create(SPEC, newRequest()));
	assert.ok(Date.now() - started < TIMEOUTS.probeMs, "create did not wait for the outside addresses' probe, which never answers here");
	const probes = probesOf(channel, ref.id);
	assert.deepEqual(probes[0], [], "the gate: computerd probe with no target, first");
	assert.equal(probes.filter((targets) => targets.length === 0).length, 1, "one gate probe: the read-back's own");
	assert.ok(ref.tripwire instanceof Promise, "the tripwire is create's to hand on");
	assert.equal(await settled(ref.tripwire), false, "still trying the outside addresses");
	const tried = probes.filter((targets) => targets.length > 0);
	assert.equal(tried.length, 1, "the tripwire tried once");
	for (const target of [...TARGETS, "127.0.0.1:8231", "[::1]:8231", "127.0.0.1:5900", "[::1]:5900"]) assert.ok(tried[0].includes(target), `the tripwire tries ${target}: ${tried[0].join(", ")}`);
	const wire = await ref.tripwire;
	assert.equal(wire.ok, false, "a probe that never answers is no pass");
	assert.equal(only(api).deleted, true, "and the computer is deleted");
});

test("Orgo: a gate that fails refuses create in words, deletes the computer, and tries no outside address", async () => {
	const cases = [
		["an IPv4 default route", { routes: [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unicast", "eth0")] }, /network: declared none, read back a route out: inet unicast 0\.0\.0\.0\/0 dev eth0/],
		["an IPv6 default route", { routes: [...LOOPBACK_ROUTES, route("inet6", "::/0", "unicast", "eth0")] }, /network: declared none, read back a route out: inet6 unicast ::\/0 dev eth0/],
		["a route on another interface", { routes: [...LOOPBACK_ROUTES, route("inet", "10.0.0.0/8", "unicast", "eth0")] }, /read back a route out: inet unicast 10\.0\.0\.0\/8 dev eth0/],
		["a resolver listening", { dns: { listeners: [{ protocol: "udp", address: "127.0.0.53", port: 53 }], incomplete: [] } }, /network: declared none, read back a resolver it can reach: udp 127\.0\.0\.53:53 listens on port 53/],
		["routes the probe could not dump", { routes: null }, /network: declared none, and the routes could not be read \(cannot dump the inet routes over rtnetlink: operation not supported\)/],
		["no nameservers read", { nameservers: null }, /network: declared none, and the probe reported no nameservers/],
		["port-53 listeners not all read", { dns: { listeners: [], incomplete: ["/proc/net/udp: permission denied"] } }, /the port-53 listeners could not all be read \(\/proc\/net\/udp: permission denied\)/],
		["a probe that reports none of it", { probe: "no-gate" }, /could not be read.*no nameservers.*no port-53 listeners/],
	];
	for (const [what, box, words] of cases) {
		const { api, channel, provider } = setup(box);
		const refused = await provider.create(SPEC, newRequest());
		assert.equal(refused.error?.code, "refused", `${what}: ${JSON.stringify(refused)}`);
		assert.match(refused.error.message, /it did not match its spec: /, what);
		assert.match(refused.error.message, words, what);
		assert.match(refused.error.message, /was deleted/, what);
		const record = only(api);
		assert.equal(record.deleted, true, what);
		assert.deepEqual(probesOf(channel, record.id).filter((targets) => targets.length > 0), [], `${what}: no outside address tried`);
	}
});

test("Orgo's tripwire: an outside address, or Orgo's agent on a loopback, that answers deletes the computer and fails in words", async () => {
	for (const reached of ["1.1.1.1:443", "127.0.0.1:8231"]) {
		const { api, provider } = setup({ reached: [reached] });
		const ref = made(await provider.create(SPEC, newRequest()));
		const wire = await ref.tripwire;
		assert.equal(wire.ok, false, reached);
		assert.equal(wire.error.code, "refused", reached);
		assert.match(wire.error.message, new RegExp(`the computer ${ref.name} was deleted: network: declared none, read back an answer from ${reached.replace(/\./g, "\\.")}`), reached);
		assert.equal(only(api).deleted, true, reached);
	}
});

test("Orgo's tripwire: a probe that errors, exits non-zero, writes no report or never answers fails in words and deletes the computer, never a pass", async () => {
	const cases = [
		["error", /the probe in computer-[0-9a-f]{12}\S* failed: .*the probe could not be started/],
		["exit 1", /the probe in computer-[0-9a-f]{12}\S* exited with 1: computerd probe: socket: too many open files/],
		["garbage", /wrote what is not its report: not json/],
		["hang", /the probe in computer-[0-9a-f]{12}\S* (?:failed|did not)/],
	];
	for (const [tripwire, words] of cases) {
		const { api, provider } = setup({ tripwire });
		const ref = made(await provider.create(SPEC, newRequest()));
		const wire = await ref.tripwire;
		assert.equal(wire.ok, false, tripwire);
		assert.match(wire.error.message, /network none's tripwire could not try the outside addresses, so it proves nothing: /, tripwire);
		assert.match(wire.error.message, words, tripwire);
		assert.match(wire.error.message, /was deleted/, tripwire);
		assert.equal(only(api).deleted, true, tripwire);
	}
});

test("Orgo's tripwire: nothing answering passes and leaves the computer; an address that accepted and sent nothing back is said on onNote, not in create's notes", async () => {
	const { api, provider, notes } = setup({ accepted: ["1.1.1.1:443"] });
	const ref = made(await provider.create(SPEC, newRequest()));
	assert.deepEqual(await ref.tripwire, { ok: true, value: undefined });
	assert.equal(only(api).deleted, false);
	assert.deepEqual(notes, [{ computer: ref.name, note: "network: none; accepted with no answer (no bytes came back): 1.1.1.1:443" }]);
	assert.equal((ref.notes ?? []).some((note) => /accepted with no answer/.test(note)), false, "create answered before they were tried");
	const quiet = setup();
	const none = made(await quiet.provider.create(SPEC, newRequest()));
	assert.deepEqual(await none.tripwire, { ok: true, value: undefined });
	assert.deepEqual(quiet.notes, [], "nothing accepted: nothing said");
});

test("Orgo: an agent's computer whose daemon an attach replaces runs the gate, then the outside addresses, before the attach answers", async () => {
	const { channel, provider, box } = setup();
	const ref = made(await provider.create(OWNED, newRequest()));
	await ref.tripwire;
	made(await provider.release(ref, "detach"));
	channel.boxOf(ref.id).init.version = "0.0.1";
	box.routes = [...LOOPBACK_ROUTES, route("inet", "0.0.0.0/0", "unicast", "eth0")];
	const refused = await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 1 } });
	assert.equal(refused.ok, false, JSON.stringify(refused));
	assert.match(refused.error.message, /network: declared none, read back a route out: inet unicast 0\.0\.0\.0\/0 dev eth0/);
	delete box.routes;
	channel.boxOf(ref.id).init.version = "0.0.1";
	const before = probesOf(channel, ref.id).length;
	const replaced = made(await provider.attach({ id: ref.id }, { claim: { run: "run-2", epoch: 2 } }));
	assert.match(replaced.notes[0], /was replaced/);
	const after = probesOf(channel, ref.id).slice(before);
	assert.ok(after.some((targets) => targets.length === 0), "the gate's probe ran on the new init");
	assert.ok(after.some((targets) => targets.includes("1.1.1.1:443")), "the outside addresses were tried before the attach answered");
});
